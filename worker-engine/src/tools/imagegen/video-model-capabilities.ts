import { VIDEO_DURATION_BOUNDS_SECONDS } from "./video-model-limits.ts";

export type VideoFrameImageKind = "first_frame" | "last_frame";

export interface VideoModelCapabilities {
  textToVideo: true;
  frameImages: readonly VideoFrameImageKind[];
  inputReferences: boolean;
  hasAudio: boolean;
  /** Null means no discrete provider duration set is declared in this catalog. */
  supportedDurationSeconds: readonly number[] | null;
}

const VEO_DURATION_SECONDS = [4, 6, 8] as const;
const FIRST_FRAME_LEGACY: VideoModelCapabilities = {
  textToVideo: true,
  frameImages: ["first_frame"],
  inputReferences: false,
  hasAudio: true,
  supportedDurationSeconds: null,
};
const FIRST_LAST_FRAME: VideoModelCapabilities = {
  textToVideo: true,
  frameImages: ["first_frame", "last_frame"],
  inputReferences: false,
  hasAudio: true,
  supportedDurationSeconds: null,
};
const FIRST_FRAME_ONLY: VideoModelCapabilities = {
  ...FIRST_LAST_FRAME,
  frameImages: ["first_frame"],
};
const VEO: VideoModelCapabilities = {
  ...FIRST_LAST_FRAME,
  supportedDurationSeconds: VEO_DURATION_SECONDS,
};
const SEEDANCE: VideoModelCapabilities = {
  ...FIRST_LAST_FRAME,
  inputReferences: true,
};

/**
 * Keyframe / reference input capabilities for every model an agent or user can
 * resolve at a `video_generation` node. This MUST cover the same curated id set
 * as `VIDEO_MODEL_LIMITS` (video-model-limits.ts) — a resolved model is checked
 * against BOTH catalogs in `video-studio/job-actions.ts`, so a model present in
 * one but not the other silently falls back (first-frame-only here, pass-through
 * there). The `video-model-capabilities.test.ts` cross-catalog test pins the two
 * key sets equal; `""` (the "use project default" sentinel) is capabilities-only.
 *
 * The union is intentional: Studio node-inspector models (VIDEO_GEN_MODELS) reach
 * a node as an explicit `model`, and workspace-default models (VIDEO_MODEL_IDS)
 * reach it when `model` is empty and the project default resolves at run time.
 */
const VIDEO_MODEL_CAPABILITIES: Record<string, VideoModelCapabilities> = {
  "": FIRST_FRAME_LEGACY,
  "google/veo-3.1-lite": VEO,
  "google/veo-3.1-fast": VEO,
  "bytedance/seedance-2.0-fast": SEEDANCE,
  "bytedance/seedance-2.0": SEEDANCE,
  "bytedance/seedance-2.5": { ...SEEDANCE, supportedDurationSeconds: Array.from({ length: 27 }, (_, i) => i + 4) },
  "kwaivgi/kling-v3.0-pro": FIRST_LAST_FRAME,
  "alibaba/wan-3.0": FIRST_FRAME_ONLY,
  "alibaba/wan-2.7": FIRST_LAST_FRAME,
};

/**
 * Curated model ids with an explicit capabilities entry (excludes the `""`
 * project-default sentinel). Named contract for the cross-catalog sync test that
 * keeps `VIDEO_MODEL_CAPABILITIES` and `VIDEO_MODEL_LIMITS` covering the same set.
 */
export const VIDEO_MODEL_CAPABILITY_IDS: readonly string[] = Object.keys(VIDEO_MODEL_CAPABILITIES).filter(
  (id) => id !== "",
);

/**
 * True when `model` is one of the curated, provider-verified video models we
 * clamp + capability-check. A resolved node model must be one of these before we
 * spend on a generation — an unlisted id (e.g. a hallucinated
 * "bytedance/seedance-1-pro") is rejected at the enqueue boundary in
 * `job-actions.ts` with the valid list, instead of 400ing at OpenRouter after
 * the user has already waited on a queued job.
 */
export function isSupportedVideoModel(model: string): boolean {
  return VIDEO_MODEL_CAPABILITY_IDS.includes(model);
}

export function getVideoModelCapabilities(model: string | null | undefined): VideoModelCapabilities {
  return VIDEO_MODEL_CAPABILITIES[model ?? ""] ?? FIRST_FRAME_LEGACY;
}

export function supportsVideoInputMode(
  model: string,
  input: { firstFrame: boolean; lastFrame: boolean; references: boolean },
): { ok: true } | { ok: false; reason: string } {
  const capabilities = getVideoModelCapabilities(model);
  if (input.firstFrame && !capabilities.frameImages.includes("first_frame")) {
    return { ok: false, reason: `${model} does not support first-frame image input` };
  }
  if (input.lastFrame && !capabilities.frameImages.includes("last_frame")) {
    return { ok: false, reason: `${model} does not support last-frame image input` };
  }
  if (input.references && !capabilities.inputReferences) {
    return { ok: false, reason: `${model} does not support reference image input` };
  }
  return { ok: true };
}

export function supportsVideoDuration(model: string, seconds: unknown): { ok: true } | { ok: false; reason: string } {
  if (seconds === undefined) return { ok: true };
  const [minSeconds, maxSeconds] = VIDEO_DURATION_BOUNDS_SECONDS;
  if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < minSeconds || seconds > maxSeconds) {
    return {
      ok: false,
      reason: `video clip duration must be an integer between ${minSeconds} and ${maxSeconds} seconds; received ${String(seconds)}`,
    };
  }
  const supported = getVideoModelCapabilities(model).supportedDurationSeconds;
  if (!supported || supported.includes(seconds)) return { ok: true };
  return {
    ok: false,
    reason: `${model} supports clip durations of ${formatDurationList(supported)} seconds; received ${seconds}`,
  };
}

function formatDurationList(values: readonly number[]): string {
  if (values.length <= 1) return String(values[0] ?? "");
  return `${values.slice(0, -1).join(", ")}, or ${values.at(-1)}`;
}
