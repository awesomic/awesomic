/**
 * OpenRouter video generation client.
 * Uses OpenRouter's async video API: submit, poll, download content.
 */

import { runtimeProxySessionHeaders } from "@/runtime/runtime-wire.ts";
import { type GenerationRequestInputs, redactGenerationError } from "../../queue/video-error-messages.ts";
import {
  heldAnswerLost,
  isConnectionLostError,
  MEDIA_REQUEST_IN_PROGRESS,
  MEDIA_REQUEST_KEY_HEADER,
  MEDIA_REQUEST_REPLAY_METHOD,
  MEDIA_REQUEST_RESULT_EXPIRED,
  MediaAnswerLostError,
  mediaRequestReplayErrorCode,
} from "../../sandbox/proxy/media-request-replay-contract.ts";
import {
  BROKER_UPSTREAM_PRECONNECT_ERROR,
  type MediaRejectionSource,
  parseBrokerUpstreamTransportError,
} from "../../sandbox/proxy/upstream-transport-contract.ts";
import { isBrokerResponseFailure, parseBrokerResponseBody, readableResponseBody } from "../broker-response.ts";
import { error as stderrError, info as stderrInfo, warn as stderrWarn } from "./log-helpers.ts";
import { openRouterErrorEnvelope } from "./openrouter-error-envelope.ts";
import { resolveGenerationCostUsd } from "./openrouter-generation-cost.ts";
import { isBrokeredOpenRouterBaseUrl, isStudioBrokerAnswer, studioMediaRefusal } from "./studio-media-refusal.ts";
import { supportsVideoInputMode } from "./video-model-capabilities.ts";
import { clampVideoParamsForModel, type VideoAspectRatio, type VideoResolution } from "./video-model-limits.ts";
import { isMp4VideoData } from "./video-storage.ts";

const log = {
  info: (msg: string, extra: Record<string, unknown> = {}) =>
    stderrInfo(msg, { component: "openrouter-video-client", ...extra }),
  warn: (msg: string, extra: Record<string, unknown> = {}) =>
    stderrWarn(msg, { component: "openrouter-video-client", ...extra }),
  error: (msg: string, extra: Record<string, unknown> = {}) =>
    stderrError(msg, { component: "openrouter-video-client", ...extra }),
};

/** Request parameters for video generation. */
export interface VideoGenerateParams {
  prompt: string;
  seconds?: number;
  size?: string; // "auto" or "WIDTHxHEIGHT"
  imageUrl?: string;
  firstFrameUrl?: string;
  lastFrameUrl?: string;
  referenceImageUrls?: string[];
}

/** Configuration for the OpenRouter video client. */
export interface OpenRouterVideoConfig {
  apiKey: string;
  model: string;
  timeoutMs: number;
  baseUrl: string;
  /** Polling cadence while the OpenRouter job is pending. Tests pass a small value. */
  pollIntervalMs?: number;
  /** Override the retry backoff base (default 5 s). Tests pass 10 ms to skip waits. */
  retryInitialDelayMs?: number;
}

/** Parsed result from video generation. */
export interface VideoGenerationResult {
  video_data: ArrayBuffer;
  source_url: string;
  job_id: string;
  generation_id: string | undefined;
  model: string;
  /** API-reported cost, or undefined if OpenRouter didn't include it. */
  cost_usd: number | undefined;
  latency_ms: number;
  duration_seconds: number | undefined;
  /** One logical generation must issue exactly one provider submission. */
  submit_count: number;
  /** Number of GET attempts made while polling the submitted job. */
  poll_count: number;
}

export type VideoGenerationFailureStage = "resolve_input" | "connect" | "submit" | "poll" | "download";

export type VideoGenerationFailureCategory =
  | "invalid_input"
  | "unknown_outcome"
  | "rate_limit"
  | "client_error"
  | "server_error"
  | "malformed_response"
  | "terminal_status"
  | "timeout"
  | "invalid_content"
  | "transport";

/**
 * Safe failure details that callers may log or serialize. The raw provider body
 * never crosses this boundary: `reason` is the only text derived from it, and
 * it has already been through redactGenerationError (no request prompt or image
 * references, data URIs, signed URLs, tokens or keys; at most GENERATION_ERROR_MAX_CHARS).
 */
export interface VideoGenerationFailureMetadata {
  stage: VideoGenerationFailureStage;
  category: VideoGenerationFailureCategory;
  httpStatus?: number;
  jobIdPresent: boolean;
  /**
   * The provider job id once the provider issued one. It is an opaque handle,
   * not a credential: a job the provider has not ended can be collected again
   * by passing it back to `generateVideo` instead of submitting a new paid job.
   */
  jobId?: string;
  submitCount: number;
  pollCount: number;
  /**
   * Set for a non-retryable submit rejection (4xx other than 429) and for a job
   * the provider ended as failed, cancelled or expired.
   */
  rejectedBy?: MediaRejectionSource;
  /** Sanitized rejection text; absent when the rejection had no reason. */
  reason?: string;
}

interface VideoRejection {
  rejectedBy: MediaRejectionSource;
  reason?: string;
}

class VideoGenerationError extends Error {
  constructor(
    message: string,
    readonly metadata: VideoGenerationFailureMetadata,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "VideoGenerationError";
  }
}

/**
 * Return only the stable, non-secret metadata carried by generateVideo errors.
 * Arbitrary errors return undefined so callers cannot accidentally serialize
 * provider response bodies or transport internals.
 */
export function getVideoGenerationFailureMetadata(error: unknown): VideoGenerationFailureMetadata | undefined {
  if (!(error instanceof VideoGenerationError)) return undefined;
  return { ...error.metadata };
}

const DEFAULT_CONFIG: Partial<OpenRouterVideoConfig> = {
  model: "google/veo-3.1-lite",
  timeoutMs: 600_000,
  baseUrl: "https://openrouter.ai/api/v1",
};

const MAX_POLL_RETRIES = 2;
const INITIAL_DELAY_MS = 5_000;
const BACKOFF_FACTOR = 2;
const DEFAULT_POLL_INTERVAL_MS = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;
const SUBMIT_OUTCOME_UNKNOWN_ERROR =
  "Video provider outcome is unknown, so the request was not retried to avoid duplicate charges.";
const SUBMIT_PRECONNECT_ERROR =
  "Video provider connection failed before submission. The request was not retried to avoid duplicate charges.";
const SUBMIT_RATE_LIMIT_ERROR = "Video provider rate limited the submit request. Please try again later.";

export type VideoJobStatus = "pending" | "in_progress" | "completed" | "failed" | "cancelled" | "expired";

export interface SubmitVideoResponse {
  id: string;
  polling_url: string;
  status: VideoJobStatus;
  generation_id?: string;
}

export interface PollVideoResponse extends SubmitVideoResponse {
  unsigned_urls?: string[];
  usage?: {
    cost?: number;
    is_byok?: boolean;
  };
  error?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

interface VideoAttemptCounts {
  submitCount: number;
  pollCount: number;
}

class VideoOperationFailure extends Error {
  constructor(
    readonly stage: VideoGenerationFailureStage,
    readonly category: VideoGenerationFailureCategory,
    message: string,
    readonly httpStatus?: number,
    cause?: unknown,
    readonly rejection?: VideoRejection,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "VideoOperationFailure";
  }
}

/**
 * Who rejected a submit and why, read once from the response. Brokered
 * requests know the source from the broker's relay header; a direct request
 * can only have been rejected by the provider. OpenRouter wraps its reason in
 * `{ error: { message } }`; any other body is used as text. A provider body can
 * echo the request, so the request's own prompt and image references are
 * redacted from the reason.
 */
function describeSubmitRejection(
  response: Response,
  body: string,
  baseUrl: string,
  params: VideoGenerateParams,
): VideoRejection {
  const rejectedBy: MediaRejectionSource = isStudioBrokerAnswer(response, baseUrl) ? "studio_broker" : "provider";
  let text = body.trim();
  // Not a JSON object: the body text is the reason. Studio's own refusal reads
  // the same way the image client reads it, code first.
  const parsed = parseBrokerResponseBody(response, text);
  const studioRefusal = studioMediaRefusal(response, text, baseUrl);
  if (studioRefusal) text = studioRefusal.message;
  else if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === "string") {
    text = parsed.error.message.trim();
  }
  return redactedRejection(rejectedBy, text, params);
}

/** What the request sent, so a provider reason that echoes it can be redacted. */
function videoRequestInputs(params: VideoGenerateParams): GenerationRequestInputs {
  return [
    params.prompt,
    params.firstFrameUrl,
    params.imageUrl,
    params.lastFrameUrl,
    ...(params.referenceImageUrls ?? []),
  ];
}

function redactedRejection(
  rejectedBy: MediaRejectionSource,
  text: string,
  params: VideoGenerateParams,
): VideoRejection {
  const reason = redactGenerationError(text, videoRequestInputs(params));
  return reason.length === 0 ? { rejectedBy } : { rejectedBy, reason };
}

class VideoRequestTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`OpenRouter video request timed out after ${timeoutMs}ms`);
    this.name = "VideoRequestTimeoutError";
  }
}

function failureCategoryForHttpStatus(status: number): VideoGenerationFailureCategory {
  if (status === 429) return "rate_limit";
  if (status >= 500) return "server_error";
  return "client_error";
}

function isVideoJobStatus(value: unknown): value is VideoJobStatus {
  return (
    value === "pending" ||
    value === "in_progress" ||
    value === "completed" ||
    value === "failed" ||
    value === "cancelled" ||
    value === "expired"
  );
}

function isSafeProviderJobId(value: string): boolean {
  return value.trim().length > 0 && value !== "." && value !== "..";
}

function parseSubmitResponse(raw: unknown, httpStatus: number): SubmitVideoResponse {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.polling_url !== "string") {
    // Not a job record: OpenRouter's error envelope sent with a success status
    // names its reason; anything else is malformed.
    throw openRouterErrorEnvelope(raw, httpStatus) ?? new Error("Malformed OpenRouter video submit response");
  }
  if (!isSafeProviderJobId(raw.id)) {
    throw new Error("Malformed OpenRouter video submit response: invalid id");
  }
  if (!isVideoJobStatus(raw.status)) {
    throw new Error("Malformed OpenRouter video submit response: invalid status");
  }
  return {
    id: raw.id,
    polling_url: raw.polling_url,
    status: raw.status,
    generation_id: typeof raw.generation_id === "string" ? raw.generation_id : undefined,
  };
}

function parsePollResponse(raw: unknown, httpStatus: number): PollVideoResponse {
  const base = parseSubmitResponse(raw, httpStatus);
  const record = raw as Record<string, unknown>;
  const unsignedUrls = Array.isArray(record.unsigned_urls)
    ? record.unsigned_urls.filter((url): url is string => typeof url === "string" && url.length > 0)
    : undefined;
  const usage = isRecord(record.usage)
    ? {
        cost: typeof record.usage.cost === "number" ? record.usage.cost : undefined,
        is_byok: typeof record.usage.is_byok === "boolean" ? record.usage.is_byok : undefined,
      }
    : undefined;

  return {
    ...base,
    unsigned_urls: unsignedUrls,
    usage,
    error: typeof record.error === "string" ? record.error : undefined,
  };
}

function normalizeUrl(url: string, baseUrl: string): string {
  if (url.startsWith("/api/") && isBrokeredOpenRouterBaseUrl(baseUrl)) {
    const base = new URL(baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
    const prefix = base.pathname.replace(/\/api\/v1\/?$/, "");
    return `${base.origin}${prefix}${url}`;
  }
  return new URL(url, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`).toString();
}

/**
 * Brokered jobs are addressed by their provider-issued id, never by a returned
 * absolute URL. This keeps the scoped sandbox token on the broker origin and
 * treats the opaque id as exactly one path segment.
 */
function brokerVideoJobUrl(baseUrl: string, jobId: string, suffix = ""): string {
  return normalizeUrl(`videos/${encodeURIComponent(jobId)}${suffix}`, baseUrl);
}

function resolveVideoPollingUrl(submitResult: SubmitVideoResponse, baseUrl: string): string {
  if (isBrokeredOpenRouterBaseUrl(baseUrl)) {
    return brokerVideoJobUrl(baseUrl, submitResult.id);
  }
  const pollingUrl = normalizeUrl(submitResult.polling_url, baseUrl);
  if (!shouldSendAuthHeader(pollingUrl, baseUrl)) {
    throw new Error("Malformed OpenRouter video submit response: polling URL origin does not match provider");
  }
  return pollingUrl;
}

/**
 * Translate the caller's pixel size hint into the aspect ratio + resolution
 * OpenRouter expects. Sizes originate from the project aspect
 * (VIDEO_SIZE_BY_ASPECT in queue/video-generation-worker.ts). 4:5 has no
 * counterpart in any model's supported sizes, so it arrives as "1080x1920" and
 * requests 9:16 — the only portrait aspect every catalog model accepts — which
 * keeps the vertical framing instead of losing it to a landscape fallback.
 * "864x1080" is the retired 4:5 encoding, kept so in-flight jobs queued before
 * that change still decode to portrait. Per-model validity is settled by the
 * clamp, not here.
 */
function buildVideoOptions(size: string | undefined): {
  aspectRatio?: VideoAspectRatio;
  resolution?: VideoResolution;
} {
  switch (size) {
    case "1920x1080":
      return { aspectRatio: "16:9", resolution: "1080p" };
    case "1080x1920":
      return { aspectRatio: "9:16", resolution: "1080p" };
    case "1080x1080":
      return { aspectRatio: "1:1", resolution: "1080p" };
    case "864x1080":
      return { aspectRatio: "9:16", resolution: "1080p" };
    case "1024x576":
      return { aspectRatio: "16:9", resolution: "720p" };
    case "auto":
    case undefined:
      return { aspectRatio: "16:9", resolution: "720p" };
    default:
      return {};
  }
}

class UnsupportedVideoModelInputError extends Error {
  constructor(message: string) {
    super(`UNSUPPORTED_VIDEO_MODEL_INPUT: ${message}`);
    this.name = "UnsupportedVideoModelInputError";
  }
}

/**
 * Assemble the aspect ratio, resolution, and duration OpenRouter expects for
 * `model`, clamping the agent's requested size/seconds into the model's valid
 * envelope so a 720p-only model (Kling, Seedance Fast), a model without a square
 * size (every Veo tier), or a discrete-duration model never gets a 400.
 */
export function resolveVideoRequestBody(
  params: VideoGenerateParams,
  model: string,
): { aspect_ratio?: VideoAspectRatio; resolution?: VideoResolution; duration?: number } {
  const clamped = clampVideoParamsForModel(model, { ...buildVideoOptions(params.size), seconds: params.seconds });
  return {
    ...(clamped.aspectRatio ? { aspect_ratio: clamped.aspectRatio } : {}),
    ...(clamped.resolution ? { resolution: clamped.resolution } : {}),
    ...(clamped.seconds != null ? { duration: clamped.seconds } : {}),
  };
}

export function buildVideoRequestBody(
  params: VideoGenerateParams,
  config: Pick<OpenRouterVideoConfig, "model">,
): Record<string, unknown> {
  const firstFrameUrl = params.firstFrameUrl ?? params.imageUrl;
  const references = params.referenceImageUrls?.filter((url) => url.length > 0) ?? [];
  const support = supportsVideoInputMode(config.model, {
    firstFrame: Boolean(firstFrameUrl),
    lastFrame: Boolean(params.lastFrameUrl),
    references: references.length > 0,
  });
  if (!support.ok) throw new UnsupportedVideoModelInputError(support.reason);

  const body: Record<string, unknown> = {
    model: config.model,
    prompt: params.prompt,
    ...resolveVideoRequestBody(params, config.model),
  };

  const frameImages: Array<Record<string, unknown>> = [];
  if (firstFrameUrl) {
    frameImages.push({ frame_type: "first_frame", type: "image_url", image_url: { url: firstFrameUrl } });
  }
  if (params.lastFrameUrl) {
    frameImages.push({ frame_type: "last_frame", type: "image_url", image_url: { url: params.lastFrameUrl } });
  }
  if (frameImages.length > 0) body.frame_images = frameImages;

  if (references.length > 0) {
    body.input_references = references.map((url) => ({ type: "image_url", image_url: { url } }));
  }

  return body;
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new VideoRequestTimeoutError(timeoutMs);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function readErrorBody(response: Response): Promise<string> {
  return await response
    .text()
    .then((raw) => readableResponseBody(response, raw))
    .catch(() => "Unknown error");
}

export async function submitVideoJob(
  params: VideoGenerateParams,
  config: OpenRouterVideoConfig,
  counts?: VideoAttemptCounts,
  /**
   * Names this logical submit to the media broker; the same key on its retry.
   * `replay` asks the broker for the lost answer again instead of submitting.
   */
  keyed?: { key: string; replay: boolean },
): Promise<SubmitVideoResponse> {
  let body: Record<string, unknown>;
  try {
    body = buildVideoRequestBody(params, config);
  } catch (error) {
    throw new VideoOperationFailure(
      "resolve_input",
      "invalid_input",
      error instanceof Error ? error.message : "Invalid video generation input",
      undefined,
      error,
    );
  }

  let response: Response;
  const requestKey = keyed?.key;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.apiKey}`,
    ...runtimeProxySessionHeaders(process.env.SOMIC_SESSION_ID, process.env.SOMIC_TURN_ID),
    ...(requestKey ? { [MEDIA_REQUEST_KEY_HEADER]: requestKey } : {}),
  };
  if (counts && !keyed?.replay) counts.submitCount++;
  try {
    // A replay request has no body: no broker can turn it into a second paid submit.
    response = await fetchWithTimeout(
      `${config.baseUrl}/videos`,
      keyed?.replay
        ? { method: MEDIA_REQUEST_REPLAY_METHOD, headers }
        : { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) },
    );
  } catch (error) {
    // Without provider-supported idempotency a transport error or timeout can
    // arrive after OpenRouter accepted the paid request. Every transport
    // outcome is therefore terminal for this logical generation.
    throw new VideoOperationFailure("connect", "unknown_outcome", SUBMIT_OUTCOME_UNKNOWN_ERROR, undefined, error);
  }

  if (!response.ok) {
    // A replay request cannot submit anything, so a busy or briefly
    // unavailable broker is simply asked again (bounded, like IN_PROGRESS).
    if (keyed?.replay && (response.status === 429 || response.status >= 500)) throw new VideoSubmitInProgress();
    if (response.status === 429) {
      throw new VideoOperationFailure("submit", "rate_limit", SUBMIT_RATE_LIMIT_ERROR, response.status);
    }
    if (requestKey && (response.status === 409 || response.status === 410)) {
      const replayCode = mediaRequestReplayErrorCode(
        parseBrokerResponseBody(
          response,
          await response
            .clone()
            .text()
            .catch(() => ""),
        ),
      );
      if (replayCode === MEDIA_REQUEST_IN_PROGRESS) throw new VideoSubmitInProgress();
      if (replayCode === MEDIA_REQUEST_RESULT_EXPIRED) {
        throw new VideoOperationFailure("submit", "unknown_outcome", SUBMIT_OUTCOME_UNKNOWN_ERROR, response.status);
      }
    }
    // Any other refusal of a replay request (an old broker refuses its method)
    // leaves the first submit's outcome unknown; it is never submitted again.
    if (keyed?.replay) {
      throw new VideoOperationFailure("submit", "unknown_outcome", SUBMIT_OUTCOME_UNKNOWN_ERROR, response.status);
    }
    if (response.status === 502 && isBrokeredOpenRouterBaseUrl(config.baseUrl)) {
      const brokerFailure = parseBrokerUpstreamTransportError(
        parseBrokerResponseBody(response, await response.text().catch(() => "")),
      );
      if (brokerFailure === BROKER_UPSTREAM_PRECONNECT_ERROR) {
        throw new VideoOperationFailure("connect", "transport", SUBMIT_PRECONNECT_ERROR, response.status);
      }
      throw new VideoOperationFailure("submit", "unknown_outcome", SUBMIT_OUTCOME_UNKNOWN_ERROR, response.status);
    }
    // Studio's own 503 is written before any provider call — the media check
    // could not run — so the outcome is known and its reason is the answer.
    const refusal =
      response.status === 503 && isStudioBrokerAnswer(response, config.baseUrl)
        ? studioMediaRefusal(response, await response.text().catch(() => ""), config.baseUrl)
        : null;
    if (refusal) {
      throw new VideoOperationFailure("submit", "server_error", refusal.message, response.status, undefined, {
        rejectedBy: "studio_broker",
        reason: refusal.message,
      });
    }
    if (response.status >= 500) {
      throw new VideoOperationFailure("submit", "unknown_outcome", SUBMIT_OUTCOME_UNKNOWN_ERROR, response.status);
    }
    // An unreadable body has no reason to give; "Unknown error" stays out of it.
    // A page (a firewall's 403, say) is named instead of pasted as the reason;
    // an empty body stays empty, so it gives no reason either.
    const errorBody = await response
      .text()
      .then((raw) => (raw.trim() === "" ? raw : readableResponseBody(response, raw)))
      .catch(() => null);
    throw new VideoOperationFailure(
      "submit",
      failureCategoryForHttpStatus(response.status),
      `OpenRouter video API error (${response.status}): ${errorBody ?? "Unknown error"}`,
      response.status,
      undefined,
      describeSubmitRejection(response, errorBody ?? "", config.baseUrl, params),
    );
  }

  try {
    const body = parseBrokerResponseBody(response, await response.text());
    if (isBrokerResponseFailure(body)) throw new Error(body.message);
    return parseSubmitResponse(body, response.status);
  } catch (error) {
    // The accepted job's answer was cut on its way back: its outcome is unknown.
    // Only an answer the broker holds under the key may be asked for again.
    if (isConnectionLostError(error)) {
      throw new VideoOperationFailure(
        "submit",
        "unknown_outcome",
        SUBMIT_OUTCOME_UNKNOWN_ERROR,
        response.status,
        heldAnswerLost(response, error) ?? error,
      );
    }
    throw new VideoOperationFailure(
      "submit",
      "malformed_response",
      error instanceof Error ? error.message : "Malformed OpenRouter video submit response",
      response.status,
      error,
    );
  }
}

/** The broker has not handed this key's submit answer over yet; asking again submits nothing. */
class VideoSubmitInProgress extends Error {
  constructor() {
    super("The video submit is still running on Studio's media broker");
    this.name = "VideoSubmitInProgress";
  }
}

/** Asks while the broker still runs the first submit; each ask waits up to ~25 s there. */
const MAX_SUBMIT_IN_PROGRESS_ASKS = 6;
const SUBMIT_IN_PROGRESS_DELAY_MS = 2_000;

/**
 * One logical submit. Without provider idempotency a lost answer is terminal,
 * because a second POST could start a second paid job. Through the media
 * broker the submit carries a request key the broker answers at most once
 * upstream, so once the broker confirmed it holds the key, the client asks for
 * the lost answer once more with a replay request — never a second POST.
 */
export async function submitVideoJobWithRetry(
  params: VideoGenerateParams,
  config: OpenRouterVideoConfig,
  counts?: VideoAttemptCounts,
): Promise<SubmitVideoResponse> {
  if (!isBrokeredOpenRouterBaseUrl(config.baseUrl)) return await submitVideoJob(params, config, counts);
  const keyed = { key: crypto.randomUUID(), replay: false };
  let retriedLostConnection = false;
  let inProgressAsks = 0;
  for (;;) {
    try {
      return await submitVideoJob(params, config, counts, { ...keyed });
    } catch (error) {
      if (error instanceof VideoSubmitInProgress) {
        if (inProgressAsks >= MAX_SUBMIT_IN_PROGRESS_ASKS) {
          throw new VideoOperationFailure("submit", "unknown_outcome", SUBMIT_OUTCOME_UNKNOWN_ERROR, 409, error);
        }
        inProgressAsks++;
        // The broker holds the key: every later ask is a replay request, never a submit.
        keyed.replay = true;
        await sleep(config.retryInitialDelayMs ?? SUBMIT_IN_PROGRESS_DELAY_MS);
        continue;
      }
      const lostConnection =
        error instanceof VideoOperationFailure &&
        error.category === "unknown_outcome" &&
        error.cause instanceof MediaAnswerLostError;
      if (!lostConnection || retriedLostConnection) throw error;
      retriedLostConnection = true;
      keyed.replay = true;
      log.warn("Asking the broker again for a video submit answer the connection lost (same request key)", {});
      await sleep(config.retryInitialDelayMs ?? INITIAL_DELAY_MS);
    }
  }
}

/**
 * Poll one submitted job until it completes. A job the provider ends as
 * failed, cancelled or expired throws `terminal_status`; when the caller passes
 * the request `params`, that failure also carries the job's own `error` as the
 * provider's reason, redacted of the request's echoes. A job record is the
 * provider's answer even through the broker, which never writes one itself.
 */
export async function pollVideoJob(
  submitResult: SubmitVideoResponse,
  config: OpenRouterVideoConfig,
  startedAt: number,
  counts?: VideoAttemptCounts,
  params?: VideoGenerateParams,
): Promise<PollVideoResponse> {
  const pollingUrl = resolveVideoPollingUrl(submitResult, config.baseUrl);
  const deadline = startedAt + config.timeoutMs;
  let latest: PollVideoResponse = { ...submitResult };
  let consecutiveTransientFailures = 0;

  while (Date.now() < deadline) {
    if (latest.status === "completed") return latest;
    if (latest.status === "failed" || latest.status === "cancelled" || latest.status === "expired") {
      throw new VideoOperationFailure(
        "poll",
        "terminal_status",
        `OpenRouter video generation ${latest.status}: ${latest.error ?? "no error detail"}`,
        undefined,
        undefined,
        params ? redactedRejection("provider", latest.error ?? "", params) : undefined,
      );
    }

    const waitMs = Math.min(config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS, Math.max(0, deadline - Date.now()));
    if (waitMs > 0) await sleep(waitMs);

    let response: Response;
    if (counts) counts.pollCount++;
    try {
      response = await fetchWithTimeout(pollingUrl, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          ...runtimeProxySessionHeaders(process.env.SOMIC_SESSION_ID, process.env.SOMIC_TURN_ID),
        },
      });
    } catch (error) {
      if (consecutiveTransientFailures < MAX_POLL_RETRIES) {
        consecutiveTransientFailures++;
        const delayMs =
          (config.retryInitialDelayMs ?? INITIAL_DELAY_MS) * BACKOFF_FACTOR ** (consecutiveTransientFailures - 1);
        log.warn("Retrying OpenRouter video poll after transport failure", {
          job_id: submitResult.id,
          retry: consecutiveTransientFailures,
          max_retries: MAX_POLL_RETRIES,
          delay_ms: delayMs,
        });
        await sleep(delayMs);
        continue;
      }
      throw new VideoOperationFailure(
        "poll",
        error instanceof VideoRequestTimeoutError ? "timeout" : "transport",
        error instanceof Error ? error.message : "OpenRouter video poll transport failed",
        undefined,
        error,
      );
    }

    if (!response.ok) {
      const errorBody = await readErrorBody(response);
      const category = failureCategoryForHttpStatus(response.status);
      const isTransient = response.status === 429 || response.status >= 500;
      if (isTransient && consecutiveTransientFailures < MAX_POLL_RETRIES) {
        consecutiveTransientFailures++;
        const delayMs =
          (config.retryInitialDelayMs ?? INITIAL_DELAY_MS) * BACKOFF_FACTOR ** (consecutiveTransientFailures - 1);
        log.warn("Retrying OpenRouter video poll after HTTP failure", {
          job_id: submitResult.id,
          retry: consecutiveTransientFailures,
          max_retries: MAX_POLL_RETRIES,
          http_status: response.status,
          delay_ms: delayMs,
        });
        await sleep(delayMs);
        continue;
      }
      throw new VideoOperationFailure(
        "poll",
        category,
        `OpenRouter video API error (${response.status}): ${errorBody}`,
        response.status,
      );
    }

    try {
      const body = parseBrokerResponseBody(response, await response.text());
      if (isBrokerResponseFailure(body)) throw new Error(body.message);
      const pollResult = parsePollResponse(body, response.status);
      if (pollResult.id !== submitResult.id) {
        throw new Error("Malformed OpenRouter video poll response: different provider job id");
      }
      latest = pollResult;
    } catch (error) {
      throw new VideoOperationFailure(
        "poll",
        "malformed_response",
        error instanceof Error ? error.message : "Malformed OpenRouter video poll response",
        response.status,
        error,
      );
    }
    consecutiveTransientFailures = 0;
    log.info("OpenRouter video poll", { job_id: latest.id, status: latest.status });
  }

  throw new VideoOperationFailure(
    "poll",
    "timeout",
    `OpenRouter video generation timed out after ${config.timeoutMs}ms`,
  );
}

function getContentUrl(job: PollVideoResponse, baseUrl: string): string {
  if (isBrokeredOpenRouterBaseUrl(baseUrl)) {
    return brokerVideoJobUrl(baseUrl, job.id, "/content?index=0");
  }
  const fromResponse = job.unsigned_urls?.[0];
  if (fromResponse) return normalizeUrl(fromResponse, baseUrl);
  return normalizeUrl(`videos/${encodeURIComponent(job.id)}/content?index=0`, baseUrl);
}

function shouldSendAuthHeader(url: string, baseUrl: string): boolean {
  return new URL(url).origin === new URL(baseUrl).origin;
}

export async function downloadVideoContent(contentUrl: string, config: OpenRouterVideoConfig): Promise<ArrayBuffer> {
  const headers: Record<string, string> = {};
  if (shouldSendAuthHeader(contentUrl, config.baseUrl)) {
    headers.Authorization = `Bearer ${config.apiKey}`;
    Object.assign(headers, runtimeProxySessionHeaders(process.env.SOMIC_SESSION_ID, process.env.SOMIC_TURN_ID));
  }

  let response: Response;
  try {
    response = await fetchWithTimeout(contentUrl, {
      method: "GET",
      headers,
    });
  } catch (error) {
    throw new VideoOperationFailure(
      "download",
      error instanceof VideoRequestTimeoutError ? "timeout" : "transport",
      error instanceof Error ? error.message : "OpenRouter video download transport failed",
      undefined,
      error,
    );
  }

  if (!response.ok) {
    const errorBody = await readErrorBody(response);
    throw new VideoOperationFailure(
      "download",
      failureCategoryForHttpStatus(response.status),
      `Failed to download OpenRouter video (${response.status}): ${errorBody}`,
      response.status,
    );
  }

  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "video/mp4") {
    throw new VideoOperationFailure(
      "download",
      "invalid_content",
      `OpenRouter video content type was not video/mp4 (received ${contentType ?? "missing"})`,
      response.status,
    );
  }

  const videoData = await response.arrayBuffer();
  if (videoData.byteLength === 0) {
    throw new VideoOperationFailure(
      "download",
      "invalid_content",
      "OpenRouter video content was empty",
      response.status,
    );
  }
  if (!isMp4VideoData(videoData)) {
    throw new VideoOperationFailure(
      "download",
      "invalid_content",
      "OpenRouter video content was not a valid MP4",
      response.status,
    );
  }
  return videoData;
}

/**
 * The job record a collect starts from: an earlier call's provider job, named
 * by its id. The id becomes exactly one URL path segment, so it can only ever
 * address a video job under the configured base URL.
 */
function collectedVideoJob(jobId: string): SubmitVideoResponse {
  if (!isSafeProviderJobId(jobId)) {
    throw new VideoOperationFailure("resolve_input", "invalid_input", "Invalid video job id to collect");
  }
  return { id: jobId, polling_url: `videos/${encodeURIComponent(jobId)}`, status: "in_progress" };
}

/**
 * Generate a video through OpenRouter with one logical submit, same-job
 * polling, and authenticated content download. A direct submission is never
 * retried because a transport outcome can become ambiguous after a paid
 * provider accepts it; through the media broker its request key makes one
 * retry of a lost connection safe (`submitVideoJobWithRetry`).
 *
 * `collectJobId` names a job an earlier call already submitted and stopped
 * waiting for: it is polled and downloaded like a fresh one, and nothing is
 * submitted, so the provider starts and charges nothing new.
 */
export async function generateVideo(
  params: VideoGenerateParams,
  config: OpenRouterVideoConfig,
  collectJobId?: string,
): Promise<VideoGenerationResult> {
  const mergedConfig = { ...DEFAULT_CONFIG, ...config } as OpenRouterVideoConfig;
  const startedAt = Date.now();
  const counts: VideoAttemptCounts = { submitCount: 0, pollCount: 0 };
  let jobId: string | undefined;

  log.info(collectJobId === undefined ? "OpenRouter video submit" : "OpenRouter video collect", {
    model: mergedConfig.model,
    timeout_ms: mergedConfig.timeoutMs,
  });

  try {
    const submitResult =
      collectJobId === undefined
        ? await submitVideoJobWithRetry(params, mergedConfig, counts)
        : collectedVideoJob(collectJobId);
    jobId = submitResult.id;
    const completedJob = await pollVideoJob(submitResult, mergedConfig, startedAt, counts, params);
    const contentUrl = getContentUrl(completedJob, mergedConfig.baseUrl);
    const videoData = await downloadVideoContent(contentUrl, mergedConfig);

    return {
      video_data: videoData,
      source_url: contentUrl,
      job_id: completedJob.id,
      generation_id: completedJob.generation_id,
      model: mergedConfig.model,
      cost_usd: await resolveVideoCostUsd(completedJob, mergedConfig),
      latency_ms: Date.now() - startedAt,
      duration_seconds: resolveVideoRequestBody(params, mergedConfig.model).duration,
      submit_count: counts.submitCount,
      poll_count: counts.pollCount,
    };
  } catch (error) {
    if (error instanceof VideoGenerationError) throw error;
    const operation =
      error instanceof VideoOperationFailure
        ? error
        : new VideoOperationFailure(
            jobId !== undefined ? "poll" : counts.submitCount > 0 ? "submit" : "resolve_input",
            "malformed_response",
            error instanceof Error ? error.message : "OpenRouter video generation failed",
            undefined,
            error,
          );
    throw new VideoGenerationError(
      operation.message,
      {
        stage: operation.stage,
        category: operation.category,
        httpStatus: operation.httpStatus,
        jobIdPresent: jobId !== undefined,
        ...(jobId === undefined ? {} : { jobId }),
        submitCount: counts.submitCount,
        pollCount: counts.pollCount,
        ...operation.rejection,
      },
      operation,
    );
  }
}

/**
 * The real USD cost of a completed video job. Trust the inline `usage.cost`
 * for non-BYOK jobs; otherwise (cost missing, or BYOK where the poll reports
 * only OpenRouter's surcharge) look it up authoritatively by generation id.
 * Shares the resolution contract with the image client (AGENTS.md parity).
 */
async function resolveVideoCostUsd(job: PollVideoResponse, config: OpenRouterVideoConfig): Promise<number | undefined> {
  return resolveGenerationCostUsd(
    { reported: job.usage?.cost, isByok: job.usage?.is_byok === true, generationId: job.generation_id },
    { apiKey: config.apiKey, baseUrl: config.baseUrl },
  );
}
