/**
 * MCP tool-result cost extractor.
 *
 * Image, video, and embedding generation run inside MCP subprocesses
 * (`mcp-imagegen.ts`, the templates RAG server) that have no database access.
 * They surface the real OpenRouter `usage.cost` only inside the tool-result
 * JSON payload. This extractor pairs each `tool_use` with its `tool_result` by
 * `toolUseId`, reads the provider-reported cost, and hands it back so the
 * worker can record it in `usage_records` — closing the gap where OpenRouter
 * spend was billed by the provider but never reflected on the dashboard.
 *
 * Never yields a silent $0 for an image/video generation: if the provider
 * omitted `usage.cost`, a conservative configurable fallback is emitted and
 * flagged (AGENTS.md § Non-negotiable implementation rules).
 */

import { redactGenerationError } from "@/queue/video-error-messages.ts";
import { MEDIA_REJECTION_SOURCES, type MediaRejectionSource } from "@/sandbox/proxy/upstream-transport-contract.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("mcp-usage-extractor");
export const COST_BEARING_MCP_TOOL_NAMES = [
  "mcp__imagegen__generate_video",
  "mcp__imagegen__generate_image",
  "mcp__imagegen__edit_image",
  "mcp__templates__search_templates",
  "mcp__templates__search_templates_rag",
] as const;
const COST_BEARING_MCP_TOOL_NAME_SET = new Set<string>(COST_BEARING_MCP_TOOL_NAMES);

export type McpUsageType = "image_gen" | "video_gen" | "token";
export const MCP_MEDIA_USAGE_KEY_PREFIX = "mcp_media:";
/** Host-only namespace: never collides with provider-controlled tool-use ids. */
export const BROKERED_MCP_MEDIA_USAGE_KEY_PREFIX = `${MCP_MEDIA_USAGE_KEY_PREFIX}broker:`;

export function mcpMediaUsageIdempotencyKey(sessionId: string, toolUseId: string): string {
  return `${MCP_MEDIA_USAGE_KEY_PREFIX}${sessionId}:${toolUseId}`;
}

/**
 * Durable key for one host-brokered media occurrence. Unlike the native MCP
 * tool-result key above, this carries the signed accepted-message turn id so
 * a reload receipt cannot attribute an earlier session occurrence to a later
 * user request.
 */
export function brokeredMcpMediaUsageIdempotencyKey(sessionId: string, turnId: string, occurrenceId: string): string {
  return `${BROKERED_MCP_MEDIA_USAGE_KEY_PREFIX}${sessionId}:${turnId}:${occurrenceId}`;
}

export interface ExtractedUsage {
  model: string;
  costUsd: number;
  type: McpUsageType;
  /** Stable persisted tool occurrence used to deduplicate media billing replays. */
  toolUseId?: string;
  /** Provider-reported versus conservative fallback provenance. */
  costSource?: "provider" | "local_estimate";
  toolName?: string;
  jobIdPresent?: boolean;
  submitCount?: number;
  pollCount?: number;
  /** True when costUsd is a fallback estimate (provider omitted usage.cost). */
  fallback?: boolean;
}

export interface McpUsageExtractorOptions {
  /** Conservative per-image cost used only when the provider omits usage.cost. */
  imageFallbackUsd?: number;
  /** Conservative per-video cost used only when the provider omits usage.cost. */
  videoFallbackUsd?: number;
}

/** Accepts any event envelope; the content shape is narrowed at runtime. */
interface EnvelopeLike {
  content: unknown;
}

export const VIDEO_GENERATION_FAILURE_STAGES = [
  "resolve_input",
  "connect",
  "submit",
  "poll",
  "download",
  "persist_artifact",
  "record_usage",
] as const;
export type VideoGenerationFailureStage = (typeof VIDEO_GENERATION_FAILURE_STAGES)[number];

export const VIDEO_GENERATION_ERROR_CATEGORIES = [
  "invalid_input",
  "unknown_outcome",
  "rate_limit",
  "client_error",
  "server_error",
  "malformed_response",
  "terminal_status",
  "timeout",
  "invalid_content",
  "transport",
  "persistence",
] as const;
export type VideoGenerationErrorCategory = (typeof VIDEO_GENERATION_ERROR_CATEGORIES)[number];

export interface ExtractedVideoFailure {
  toolName: string;
  model: string;
  failureStage: VideoGenerationFailureStage;
  errorCategory: VideoGenerationErrorCategory;
  httpStatus?: number;
  rejectedBy?: MediaRejectionSource;
  /** Redacted and capped by redactGenerationError; never a raw provider body. */
  reason?: string;
  providerJobIdPresent: boolean;
  submitCount: number;
  pollCount: number;
  billingRecorded: false;
}

export function videoGenerationFailureEventFields(
  taskId: string,
  sessionId: string,
  failure: ExtractedVideoFailure,
): Record<string, unknown> {
  return {
    event: "video_generation_failure",
    task_id: taskId,
    session_id: sessionId,
    tool_name: failure.toolName,
    model: failure.model,
    failure_stage: failure.failureStage,
    error_category: failure.errorCategory,
    ...(failure.httpStatus === undefined ? {} : { http_status: failure.httpStatus }),
    ...(failure.rejectedBy === undefined ? {} : { rejected_by: failure.rejectedBy }),
    ...(failure.reason === undefined ? {} : { reason: failure.reason }),
    provider_job_id_present: failure.providerJobIdPresent,
    submit_attempt_count: failure.submitCount,
    poll_count: failure.pollCount,
    billing_recorded: failure.billingRecorded,
  };
}

export function videoUsagePersistenceFailureEventFields(
  taskId: string,
  sessionId: string,
  usage: Pick<ExtractedUsage, "toolName" | "model" | "jobIdPresent" | "submitCount" | "pollCount">,
): Record<string, unknown> {
  return {
    event: "video_generation_failure",
    task_id: taskId,
    session_id: sessionId,
    tool_name: usage.toolName ?? "mcp__imagegen__generate_video",
    model: usage.model,
    failure_stage: "record_usage",
    error_category: "usage_persistence_failed",
    provider_job_id_present: usage.jobIdPresent ?? false,
    submit_attempt_count: usage.submitCount ?? 1,
    poll_count: usage.pollCount ?? 0,
    billing_recorded: false,
  };
}

function classify(toolName: string): McpUsageType {
  if (toolName.endsWith("generate_video")) return "video_gen";
  if (toolName.endsWith("generate_image") || toolName.endsWith("edit_image")) return "image_gen";
  return "token";
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Parse candidate JSON objects out of a tool-result output of unknown shape. */
function parseObjects(output: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const pushFromString = (s: string) => {
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === "object") out.push(parsed as Record<string, unknown>);
    } catch {
      /* not JSON — ignore */
    }
  };
  if (typeof output === "string") {
    pushFromString(output);
  } else if (Array.isArray(output)) {
    for (const block of output) {
      if (block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string") {
        pushFromString((block as { text: string }).text);
      } else if (block && typeof block === "object") {
        out.push(block as Record<string, unknown>);
      }
    }
  } else if (output && typeof output === "object") {
    const obj = output as Record<string, unknown>;
    out.push(obj);
    if (Array.isArray(obj.content)) out.push(...parseObjects(obj.content));
    if (Array.isArray(obj.structured_content)) out.push(...parseObjects(obj.structured_content));
    if (obj.structured_content && typeof obj.structured_content === "object")
      out.push(obj.structured_content as Record<string, unknown>);
  }
  return out;
}

function stringEnumValue<const T extends readonly string[]>(value: unknown, allowed: T): T[number] | null {
  return typeof value === "string" && allowed.includes(value) ? (value as T[number]) : null;
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function modelOf(obj: Record<string, unknown>, toolName: string): string {
  const m = obj.model ?? obj.embedding_model;
  return typeof m === "string" && m.length > 0 && m.length <= 256 ? m : toolName;
}

export function isCostBearingMcpToolName(toolName: string): boolean {
  return COST_BEARING_MCP_TOOL_NAME_SET.has(toolName);
}

/**
 * Reduce a provider-authored MCP result to the only fields the usage recorder
 * needs. This is also the durable-transcript allowlist for personal Codex:
 * URLs, diagnostics, prompts, and arbitrary provider strings never survive.
 */
export function sanitizeMcpUsageResult(toolName: string, output: unknown): Record<string, unknown> | null {
  if (!isCostBearingMcpToolName(toolName)) return null;
  const objects = parseObjects(output);
  const source =
    objects.find(
      (candidate) =>
        "variants" in candidate ||
        numberOrNull(candidate.cost_usd) !== null ||
        numberOrNull(candidate.total_cost_usd) !== null ||
        numberOrNull(candidate.embedding_cost_usd) !== null,
    ) ?? objects[0];
  if (!source) return null;

  const sanitized: Record<string, unknown> = {};
  if (typeof source.model === "string" && source.model.length > 0 && source.model.length <= 256) {
    sanitized.model = source.model;
  }
  if (
    typeof source.embedding_model === "string" &&
    source.embedding_model.length > 0 &&
    source.embedding_model.length <= 256
  ) {
    sanitized.embedding_model = source.embedding_model;
  }
  for (const key of ["cost_usd", "total_cost_usd", "embedding_cost_usd"] as const) {
    const value = numberOrNull(source[key]);
    if (value !== null) sanitized[key] = value;
  }
  if (Array.isArray(source.variants)) {
    const variants = source.variants.flatMap((variant) => {
      if (!variant || typeof variant !== "object" || Array.isArray(variant)) return [];
      const prototype = Object.getPrototypeOf(variant);
      if (prototype !== Object.prototype && prototype !== null) return [];
      const cost = numberOrNull((variant as Record<string, unknown>).cost_usd);
      return [cost === null ? {} : { cost_usd: cost }];
    });
    sanitized.variants = variants;
  }
  if (Object.keys(sanitized).some((key) => key.includes("cost") || key === "variants")) return sanitized;
  return classify(toolName) === "token" ? null : sanitized;
}

function videoSafeMetadataOf(output: unknown): {
  jobIdPresent: boolean;
  submitCount: number;
  pollCount: number;
} {
  const objects = parseObjects(output);
  const obj =
    objects.find(
      (candidate) => "openrouter_job_id" in candidate || "submit_count" in candidate || "poll_count" in candidate,
    ) ?? {};
  const submitCount = numberOrNull(obj.submit_count);
  const pollCount = numberOrNull(obj.poll_count);
  return {
    jobIdPresent: typeof obj.openrouter_job_id === "string" && obj.openrouter_job_id.length > 0,
    submitCount: submitCount !== null && submitCount >= 0 ? submitCount : 1,
    pollCount: pollCount !== null && pollCount >= 0 ? pollCount : 0,
  };
}

export function createMcpUsageExtractor(options: McpUsageExtractorOptions = {}) {
  const imageFallbackUsd = options.imageFallbackUsd ?? 0;
  const videoFallbackUsd = options.videoFallbackUsd ?? 0;
  const toolNameById = new Map<string, string>();

  function extract(toolName: string, output: unknown): ExtractedUsage[] {
    const type = classify(toolName);
    const obj = sanitizeMcpUsageResult(toolName, output) ?? parseObjects(output)[0];
    if (!obj) return [];

    const model = modelOf(obj, toolName);

    // Image variant batch: one record per variant for an accurate count.
    if (Array.isArray(obj.variants)) {
      return obj.variants.flatMap((v) => {
        const cost = v && typeof v === "object" ? numberOrNull((v as Record<string, unknown>).cost_usd) : null;
        if (cost !== null) return [{ model, costUsd: cost, type }];
        if (type !== "token" && imageFallbackUsd > 0) {
          log.warn("image variant missing provider cost — using conservative fallback", { model, toolName });
          return [{ model, costUsd: imageFallbackUsd, type, fallback: true }];
        }
        return [];
      });
    }

    const cost = numberOrNull(obj.cost_usd) ?? numberOrNull(obj.total_cost_usd) ?? numberOrNull(obj.embedding_cost_usd);
    if (cost !== null) return [{ model, costUsd: cost, type }];

    // No provider cost. Token usage (embeddings) is not guessed; image/video
    // fall back to a flagged conservative estimate rather than a silent $0.
    if (type === "image_gen" && imageFallbackUsd > 0) {
      log.warn("image generation missing provider cost — using conservative fallback", { model, toolName });
      return [{ model, costUsd: imageFallbackUsd, type, fallback: true }];
    }
    if (type === "video_gen" && videoFallbackUsd > 0) {
      log.warn("video generation missing provider cost — using conservative fallback", { model, toolName });
      return [{ model, costUsd: videoFallbackUsd, type, fallback: true }];
    }
    return [];
  }

  return {
    /** Observe one event envelope; returns any provider-reported costs found. */
    observe(env: EnvelopeLike): ExtractedUsage[] {
      const content = env.content;
      if (!content || typeof content !== "object") return [];
      const c = content as Record<string, unknown>;
      if (c.type === "tool_use") {
        const toolUseId = c.toolUseId;
        const toolName = c.toolName;
        if (typeof toolUseId === "string" && typeof toolName === "string") toolNameById.set(toolUseId, toolName);
        return [];
      }
      if (c.type === "tool_result") {
        const toolUseId = c.toolUseId;
        if (typeof toolUseId !== "string") return [];
        const toolName = toolNameById.get(toolUseId);
        if (!toolName) return [];
        toolNameById.delete(toolUseId);
        if (c.isError) return [];
        const extracted = extract(toolName, c.output);
        const videoMetadata = videoSafeMetadataOf(c.output);
        return extracted.map((usage) =>
          usage.type === "video_gen"
            ? {
                ...usage,
                toolUseId,
                toolName,
                costSource: usage.fallback ? ("local_estimate" as const) : ("provider" as const),
                ...videoMetadata,
              }
            : usage,
        );
      }
      return [];
    },
  };
}

/**
 * Pairs a persisted generate_video tool result with its tool occurrence and
 * returns only the bounded fields permitted in worker/Sentry observability.
 * Prompt text, image references, raw provider bodies, and customer bytes are
 * intentionally never retained; a rejection (a submit 4xx, or a job the
 * provider ended as failed, cancelled or expired) keeps only its source and
 * a re-redacted, capped reason. The prompt and first frame are held in memory
 * only until the paired result arrives, to redact them from that reason.
 */
export function createMcpVideoFailureExtractor() {
  const videoToolById = new Map<string, { toolName: string; model: string; requestInputs: unknown[] }>();

  return {
    observe(env: EnvelopeLike): ExtractedVideoFailure | null {
      const content = env.content;
      if (!content || typeof content !== "object") return null;
      const c = content as Record<string, unknown>;
      if (c.type === "tool_use") {
        const toolUseId = c.toolUseId;
        const toolName = c.toolName;
        if (typeof toolUseId === "string" && typeof toolName === "string" && toolName.endsWith("generate_video")) {
          const input = c.input && typeof c.input === "object" ? (c.input as Record<string, unknown>) : {};
          const model =
            typeof input.model === "string" && input.model.length > 0 && input.model.length <= 200
              ? input.model
              : toolName;
          const requestInputs = [input.prompt, input.first_frame];
          videoToolById.set(toolUseId, { toolName, model, requestInputs });
        }
        return null;
      }
      if (c.type !== "tool_result" || typeof c.toolUseId !== "string") return null;

      const paired = videoToolById.get(c.toolUseId);
      if (!paired) return null;
      videoToolById.delete(c.toolUseId);
      if (c.isError !== true) return null;

      const metadata = parseObjects(c.output).find(
        (candidate) => "failure_stage" in candidate || "error_category" in candidate,
      );
      if (!metadata) return null;
      const failureStage = stringEnumValue(metadata.failure_stage, VIDEO_GENERATION_FAILURE_STAGES);
      const errorCategory = stringEnumValue(metadata.error_category, VIDEO_GENERATION_ERROR_CATEGORIES);
      if (!failureStage || !errorCategory) return null;

      const httpStatus = nonNegativeInt(metadata.http_status);
      const submitCount = nonNegativeInt(metadata.submit_count) ?? 0;
      const pollCount = nonNegativeInt(metadata.poll_count) ?? 0;
      const rejectedBy = stringEnumValue(metadata.rejected_by, MEDIA_REJECTION_SOURCES);
      // The tool result is written inside the sandbox, so its reason is
      // redacted again here before it reaches worker logs and Sentry. Only a
      // rejection carries one: other stages use `reason` for their own codes.
      const reason =
        rejectedBy && typeof metadata.reason === "string"
          ? redactGenerationError(metadata.reason, paired.requestInputs)
          : "";
      return {
        toolName: paired.toolName,
        model: paired.model,
        failureStage,
        errorCategory,
        ...(httpStatus !== null && httpStatus >= 100 && httpStatus <= 599 ? { httpStatus } : {}),
        ...(rejectedBy ? { rejectedBy } : {}),
        ...(reason ? { reason } : {}),
        providerJobIdPresent: metadata.provider_job_id_present === true,
        submitCount,
        pollCount,
        billingRecorded: false,
      };
    },
  };
}
