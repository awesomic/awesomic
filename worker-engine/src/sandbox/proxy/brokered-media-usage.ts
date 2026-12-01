import { OPENROUTER_IMAGES_PATH } from "@/tools/imagegen/openrouter-images-api.ts";
// worker-engine/src/sandbox/proxy/brokered-media-usage.ts
//
// Host-observed media spend.
//
// ImageGen reaches OpenRouter only through the /proxy/openrouter broker, so the
// host itself reads the upstream response that its own API key paid for. That
// observation is what Studio bills. The provider-authored `tool_result` is not
// evidence of spend: a provider can write any JSON it likes into a tool result,
// but it cannot make the host issue an upstream media request the host never
// made. Everything here is derived from the upstream response body; nothing is
// derived from the sandbox request, the MCP payload, or the provider stream.
//
// Charge identity is host-generated too. Images bill once per upstream request;
// videos bill once per provider job id, observed on the completed poll, so the
// repeated polls of one job settle exactly one charge.

import { createUsageScanner } from "./usage-capture.ts";

export type BrokeredMediaKind = "image_gen" | "video_gen";

/** One host-observed, host-priced media charge. */
export interface BrokeredMediaCharge {
  /** Host-generated charge identity — never read from provider or MCP input. */
  occurrenceId: string;
  kind: BrokeredMediaKind;
  model: string;
  costUsd: number;
}

export type BrokeredMediaRequestKind = "image" | "video_poll";

const IMAGE_PATH = "/api/v1/chat/completions";
const VIDEO_PATH_PREFIX = "/api/v1/videos/";
/** A video job record is small JSON — the rendered video is downloaded separately. */
export const VIDEO_POLL_SCAN_MAX_BYTES = 256 * 1024;
const VIDEO_OCCURRENCE_PREFIX = "vid_";
const IMAGE_OCCURRENCE_PREFIX = "img_";
const COMPLETED_VIDEO_STATUS = "completed";

/**
 * Which brokered media requests can carry a charge.
 *
 * Video submit is deliberately absent: at submit the upstream has not priced the
 * job yet, and the completed poll below settles it. `/api/v1/generation` and
 * `/api/v1/models` are lookups against an already-priced generation, and the
 * `/content` download of a finished job is bytes, not a job record — billing any
 * of them would double-charge one upstream spend.
 */
export function classifyBrokeredMediaRequest(method: string, strippedPath: string): BrokeredMediaRequestKind | null {
  if (method === "POST" && (strippedPath === IMAGE_PATH || strippedPath === `/api/v1${OPENROUTER_IMAGES_PATH}`))
    return "image";
  if (method === "GET" && isVideoJobRecordPath(strippedPath)) return "video_poll";
  return null;
}

function isVideoJobRecordPath(strippedPath: string): boolean {
  if (!strippedPath.startsWith(VIDEO_PATH_PREFIX)) return false;
  const jobSegment = strippedPath.slice(VIDEO_PATH_PREFIX.length);
  return jobSegment.length > 0 && !jobSegment.includes("/");
}

export function brokeredMediaImageOccurrenceId(nonce: string): string {
  return `${IMAGE_OCCURRENCE_PREFIX}${nonce}`;
}

export function brokeredMediaVideoOccurrenceId(jobId: string): string {
  return `${VIDEO_OCCURRENCE_PREFIX}${jobId}`;
}

export interface BrokeredMediaChargeScanner {
  observe(chunk: Uint8Array): void;
  finalize(): BrokeredMediaCharge | null;
}

/**
 * A finished generation the broker could not price. Refusing to guess is the
 * right call — see `billableCost` — but staying silent about it is not: the
 * upstream key was charged and nothing records or reports the spend, so the
 * under-billing is invisible. This is the report, not a charge.
 */
export interface BrokeredMediaUnbilled {
  kind: BrokeredMediaCharge["kind"];
  model: string | null;
  reason: "missing_cost";
}

/**
 * Read one brokered media response for the charge it proves.
 *
 * Images stream through the shared bounded head+tail usage scanner because an
 * imagegen response is multi-MB base64 with its `usage` object in the tail. A
 * video job record is small enough to parse whole, and an oversized one yields
 * no charge rather than an unbounded buffer.
 */
export function createBrokeredMediaChargeScanner(
  kind: BrokeredMediaRequestKind,
  contentType: string | null,
  imageOccurrenceId: string,
  onUnbilled?: (unbilled: BrokeredMediaUnbilled) => void,
): BrokeredMediaChargeScanner {
  return kind === "image"
    ? createImageChargeScanner(contentType, imageOccurrenceId, onUnbilled)
    : createVideoPollChargeScanner(onUnbilled);
}

function createImageChargeScanner(
  contentType: string | null,
  occurrenceId: string,
  onUnbilled?: (unbilled: BrokeredMediaUnbilled) => void,
): BrokeredMediaChargeScanner {
  const scanner = createUsageScanner("openrouter", contentType);
  return {
    observe: (chunk) => scanner.observe(chunk),
    finalize(): BrokeredMediaCharge | null {
      const observed = scanner.finalize();
      const costUsd = billableCost(observed?.providerCostUsd);
      // `observed` present means a usage block was parsed, so this really was a
      // generation — only its price is unusable. No `observed` at all is not a
      // finished generation and stays quiet.
      if (observed && costUsd === null)
        onUnbilled?.({ kind: "image_gen", model: observed.model, reason: "missing_cost" });
      if (!observed || costUsd === null) return null;
      return { occurrenceId, kind: "image_gen", model: observed.model, costUsd };
    },
  };
}

function createVideoPollChargeScanner(
  onUnbilled?: (unbilled: BrokeredMediaUnbilled) => void,
): BrokeredMediaChargeScanner {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let body = "";
  let oversized = false;
  return {
    observe(chunk: Uint8Array): void {
      if (oversized) return;
      if (body.length + chunk.byteLength > VIDEO_POLL_SCAN_MAX_BYTES) {
        oversized = true;
        body = "";
        return;
      }
      body += decoder.decode(chunk, { stream: true });
    },
    finalize(): BrokeredMediaCharge | null {
      if (oversized || !body) return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        return null;
      }
      return videoChargeFromJobRecord(parsed, onUnbilled);
    },
  };
}

function videoChargeFromJobRecord(
  record: unknown,
  onUnbilled?: (unbilled: BrokeredMediaUnbilled) => void,
): BrokeredMediaCharge | null {
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;
  const job = record as Record<string, unknown>;
  if (job.status !== COMPLETED_VIDEO_STATUS) return null;
  const jobId = typeof job.id === "string" && job.id.length > 0 && job.id.length <= 256 ? job.id : null;
  const model = typeof job.model === "string" && job.model.length > 0 && job.model.length <= 256 ? job.model : null;
  const usage = job.usage && typeof job.usage === "object" ? (job.usage as Record<string, unknown>) : null;
  const costUsd = billableCost(usage?.cost);
  // A completed job is a finished generation; anything missing here is spend we
  // cannot attribute rather than an unfinished poll.
  if (costUsd === null) onUnbilled?.({ kind: "video_gen", model, reason: "missing_cost" });
  if (!jobId || !model || costUsd === null) return null;
  return { occurrenceId: brokeredMediaVideoOccurrenceId(jobId), kind: "video_gen", model, costUsd };
}

/**
 * A charge exists only when the upstream priced it. An absent, negative, or
 * non-finite cost leaves the spend unrecorded rather than guessed — the broker
 * is the billing authority, so a guess here would be a fabricated charge.
 */
function billableCost(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Tee the brokered media response so its bytes reach the sandbox unchanged while
 * the host reads the charge out of them. Observation never alters, delays, or
 * fails the passthrough: an unbilled generation is recoverable, a broken image
 * response is not.
 */
export function wrapResponseWithBrokeredMediaCapture(
  response: Response,
  kind: BrokeredMediaRequestKind,
  imageOccurrenceId: string,
  onCharge: (charge: BrokeredMediaCharge) => void,
  onUnbilled?: (unbilled: BrokeredMediaUnbilled) => void,
): Response {
  if (!response.ok || response.body === null) return response;
  const scanner = createBrokeredMediaChargeScanner(
    kind,
    response.headers.get("content-type"),
    imageOccurrenceId,
    onUnbilled,
  );
  const capture = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      try {
        scanner.observe(chunk);
      } catch {
        // Best-effort observation only.
      }
    },
    flush() {
      try {
        const charge = scanner.finalize();
        if (charge) onCharge(charge);
      } catch {
        // Recorder failures must never surface into the passthrough stream.
      }
    },
  });
  return new Response(response.body.pipeThrough(capture), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
