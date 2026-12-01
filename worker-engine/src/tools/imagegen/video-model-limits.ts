/**
 * Per-model resolution, aspect-ratio, and duration constraints for the curated
 * video catalog.
 *
 * OpenRouter rejects (400) requests that send a resolution or duration a given
 * model does not support — Kling v3.0 Pro is 720p-only, Veo accepts only
 * discrete durations. Aspect ratio is the same kind of per-model capability: no
 * Veo size is square, while Kling, Wan, and Seedance all ship one. The UI picks
 * a model id (VIDEO_GEN_MODEL / the generate_video `model` override); the agent
 * still picks resolution, aspect, and duration. This table clamps those choices
 * into the valid envelope before they reach OpenRouter.
 *
 * Wire contract mirror: these ids are the curated video catalog surfaced on the
 * frontend — the workspace-default selector (VIDEO_MODEL_IDS) plus the Studio
 * node-inspector models (VIDEO_GEN_MODELS in ui/src/lib/video-models.ts). This id
 * set MUST stay equal to VIDEO_MODEL_CAPABILITY_IDS (video-model-capabilities.ts):
 * `job-actions.ts` consults both catalogs for the same resolved model, so a model
 * missing here silently passes through unclamped. AGENTS.md § Non-negotiable implementation rules.
 */

/**
 * Under-declared on purpose: Veo 3.1 Fast and Seedance 2.0 also accept
 * 3840x2160, which this union cannot express. Adding a 4K tier is a feature, not
 * part of the catalog's availability contract.
 */
export type VideoResolution = "720p" | "1080p";

/**
 * Aspect ratios the request path can express. Upstream, the video worker turns a
 * project aspect into a pixel size hint (SIZE_BY_ASPECT in
 * queue/video-generation-worker.ts); this is that vocabulary intersected with the
 * sizes OpenRouter declares per model. Wan 2.7 additionally lists 4:3 and 3:4
 * sizes, which nothing in the request path can ask for, so they stay undeclared.
 */
export type VideoAspectRatio = "16:9" | "9:16" | "1:1";

export interface VideoModelLimits {
  /** Allowed resolutions; the first entry is the model's canonical pick. */
  resolutions: readonly VideoResolution[];
  /** Allowed aspect ratios; the first entry is the model's canonical pick. */
  aspectRatios: readonly VideoAspectRatio[];
  /** Discrete allowed durations in seconds (mutually exclusive with durationRange). */
  durations?: readonly number[];
  /** Inclusive [min, max] duration range in seconds. */
  durationRange?: readonly [number, number];
}

/** Veo declares no square size; every other model in the catalog does. */
const ASPECTS_WITHOUT_SQUARE = ["16:9", "9:16"] as const;
const ASPECTS_WITH_SQUARE = ["16:9", "9:16", "1:1"] as const;

export const VIDEO_MODEL_LIMITS: Readonly<Record<string, VideoModelLimits>> = {
  "google/veo-3.1-lite": {
    resolutions: ["720p", "1080p"],
    aspectRatios: ASPECTS_WITHOUT_SQUARE,
    durations: [4, 6, 8],
  },
  "google/veo-3.1-fast": {
    resolutions: ["720p", "1080p"],
    aspectRatios: ASPECTS_WITHOUT_SQUARE,
    durations: [4, 6, 8],
  },
  "bytedance/seedance-2.5": {
    resolutions: ["720p"],
    aspectRatios: ASPECTS_WITH_SQUARE,
    durationRange: [4, 30],
  },
  "bytedance/seedance-2.0": {
    resolutions: ["720p", "1080p"],
    aspectRatios: ASPECTS_WITH_SQUARE,
    durationRange: [4, 15],
  },
  // Seedance 2.0 Fast caps output at 720p; same flexible duration range as the
  // full Seedance model.
  "bytedance/seedance-2.0-fast": {
    resolutions: ["720p"],
    aspectRatios: ASPECTS_WITH_SQUARE,
    durationRange: [4, 15],
  },
  "kwaivgi/kling-v3.0-pro": {
    resolutions: ["720p"],
    aspectRatios: ASPECTS_WITH_SQUARE,
    durationRange: [3, 15],
  },
  // Wan 3.0 also renders 480p, which VideoResolution does not express.
  "alibaba/wan-3.0": {
    resolutions: ["720p", "1080p"],
    aspectRatios: ASPECTS_WITH_SQUARE,
    durationRange: [2, 30],
  },
  "alibaba/wan-2.7": {
    resolutions: ["720p", "1080p"],
    aspectRatios: ASPECTS_WITH_SQUARE,
    durationRange: [2, 10],
  },
};

function modelDurationBounds(limits: VideoModelLimits): readonly [number, number] {
  if (limits.durationRange) return limits.durationRange;
  const discrete = limits.durations ?? [];
  return [Math.min(...discrete), Math.max(...discrete)];
}

/**
 * Each model's accepted durations, written out from the table so the tool
 * description states them instead of telling the agent to look them up. The
 * schema cannot express this: `model` is a free optional string, so the bound
 * a value must satisfy is not known when the schema is built. Naming every
 * model here keeps the sentence the agent reads derived from the catalog, so
 * a model whose durations change cannot leave stale text behind.
 */
export function describeVideoModelDurations(): string {
  return Object.entries(VIDEO_MODEL_LIMITS)
    .map(([model, limits]) =>
      limits.durations
        ? `${model}: exactly ${limits.durations.join(", ")}`
        : `${model}: ${limits.durationRange?.[0]}-${limits.durationRange?.[1]}`,
    )
    .join("; ");
}

/**
 * Every aspect ratio any curated model accepts, derived from the table so it
 * cannot drift from it. The tool schema uses this to offer the agent a closed
 * choice instead of a free string it has to guess at.
 */
export const VIDEO_ASPECT_RATIOS: readonly VideoAspectRatio[] = [
  ...new Set(Object.values(VIDEO_MODEL_LIMITS).flatMap((limits) => limits.aspectRatios)),
].sort();

/**
 * Widest duration any curated model can produce, derived from the table so it
 * tracks the catalog: dropping Sora 2 Pro, the only source of 16-20 s clips,
 * moves the ceiling on its own. Callers use it to reject nonsense before the
 * per-model check narrows further.
 */
export const VIDEO_DURATION_BOUNDS_SECONDS: readonly [number, number] = Object.values(VIDEO_MODEL_LIMITS).reduce<
  [number, number]
>(
  ([min, max], limits) => {
    const [modelMin, modelMax] = modelDurationBounds(limits);
    return [Math.min(min, modelMin), Math.max(max, modelMax)];
  },
  [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
);

export interface RequestedVideoParams {
  resolution?: VideoResolution;
  aspectRatio?: VideoAspectRatio;
  seconds?: number;
}

function clampToAllowed<T>(requested: T | undefined, allowed: readonly T[]): T | undefined {
  if (requested && allowed.includes(requested)) return requested;
  return allowed[0] ?? requested;
}

function nearestDuration(seconds: number, allowed: readonly number[]): number {
  return allowed.reduce((best, value) => (Math.abs(value - seconds) < Math.abs(best - seconds) ? value : best));
}

function clampDuration(seconds: number | undefined, limits: VideoModelLimits): number | undefined {
  if (seconds == null) return undefined;
  if (limits.durations && limits.durations.length > 0) return nearestDuration(seconds, limits.durations);
  if (limits.durationRange) {
    const [min, max] = limits.durationRange;
    return Math.min(max, Math.max(min, seconds));
  }
  return seconds;
}

/**
 * Clamp a requested resolution, aspect ratio, and duration into the valid
 * envelope for `model`. An unsupported aspect falls back to the model's
 * canonical one rather than to some other aspect the caller never asked for.
 * Unlisted models pass through unchanged (OpenRouter validates them directly).
 */
export function clampVideoParamsForModel(model: string, requested: RequestedVideoParams): RequestedVideoParams {
  const limits = VIDEO_MODEL_LIMITS[model];
  if (!limits) return requested;
  return {
    resolution: clampToAllowed(requested.resolution, limits.resolutions),
    aspectRatio: clampToAllowed(requested.aspectRatio, limits.aspectRatios),
    seconds: clampDuration(requested.seconds, limits),
  };
}
