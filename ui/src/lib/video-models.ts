/**
 * There are two distinct video-model catalogs living side by side:
 *
 * 1. The agent/task video-model catalog (`VIDEO_MODELS`, `VIDEO_MODEL_OPTIONS`,
 *    `VideoModelId`, `normalizeVideoModelId`) — drives the
 *    agent chat / settings video-model selector.
 * 2. The Video Studio inspector catalog (`VIDEO_GEN_MODELS`, `IMAGE_GEN_MODELS`,
 *    `RichVideoModelOption`, `getVideoStudioModelOption`) — drives the Video
 *    Studio graph node inspector, which needs per-model capability metadata
 *    (frame images, duration sets, references) the agent selector does not.
 *
 * The studio catalogs offer the same ids as the agent catalogs and are built from
 * them, so a model added or retired on one side cannot go missing on the other.
 * Only the studio-only metadata is declared separately.
 */

import { IMAGE_MODELS } from "./image-models";

// ---------------------------------------------------------------------------
// Agent / task video-model catalog
// ---------------------------------------------------------------------------

import type { ModelHint } from "@/lib/model-hints";

/** Brand vocabulary for the provider marks; intentionally wider than the model catalog. */
export type VideoModelProvider = "google" | "openai" | "bytedance" | "kuaishou" | "minimax" | "alibaba";

export type VideoModelId =
  | "google/veo-3.1-lite"
  | "google/veo-3.1-fast"
  | "bytedance/seedance-2.5"
  | "bytedance/seedance-2.0"
  | "bytedance/seedance-2.0-fast"
  | "kwaivgi/kling-v3.0-pro"
  | "alibaba/wan-3.0"
  | "alibaba/wan-2.7";

/**
 * Display tier only. veo-3.1-fast and seedance-2.0 also accept 3840x2160, which
 * this union cannot express — a 4K tier is a feature, not a catalog correction.
 */
export type VideoResolution = "720p" | "1080p";

export interface VideoModelDef {
  id: VideoModelId;
  name: string;
  providerLabel: string;
  provider: VideoModelProvider;
  description: string;
  /** Resolutions the model accepts — display metadata; the backend clamps the actual request. */
  resolutions: readonly VideoResolution[];
  /** Human-readable duration envelope, e.g. "4 / 6 / 8s" or "3–15s". */
  durationLabel: string;
  hasAudio: boolean;
  /** Plain-language guidance shown as tags on the agent-settings model list. */
  hint: ModelHint;
}

export const VIDEO_MODELS: readonly VideoModelDef[] = [
  {
    id: "google/veo-3.1-lite",
    name: "Veo 3.1 Lite",
    providerLabel: "Google DeepMind",
    provider: "google",
    description: "Fast default with native audio for quick motion drafts.",
    resolutions: ["720p", "1080p"],
    durationLabel: "4 / 6 / 8s",
    hasAudio: true,
    hint: { archetype: "fast-cheap", cost: "low", bestFor: "fast rough drafts with audio" },
  },
  {
    id: "google/veo-3.1-fast",
    name: "Veo 3.1 Fast",
    providerLabel: "Google DeepMind",
    provider: "google",
    description: "Sharper Veo pass with audio for finished clips.",
    resolutions: ["720p", "1080p"],
    durationLabel: "4 / 6 / 8s",
    hasAudio: true,
    hint: { archetype: "balanced", cost: "mid", bestFor: "social content at scale" },
  },
  {
    id: "bytedance/seedance-2.5",
    name: "Seedance 2.5",
    providerLabel: "ByteDance",
    provider: "bytedance",
    description: "Longer clips with audio and reference-image control. Up to 30 seconds at 720p.",
    resolutions: ["720p"],
    durationLabel: "4–30s",
    hasAudio: true,
    hint: { archetype: "top-tier", cost: "high", bestFor: "longer stories with consistent characters" },
  },
  {
    id: "bytedance/seedance-2.0",
    name: "Seedance 2.0",
    providerLabel: "ByteDance",
    provider: "bytedance",
    description: "ByteDance model with audio and long takes up to 15 seconds.",
    resolutions: ["720p", "1080p"],
    durationLabel: "4–15s",
    hasAudio: true,
    hint: { archetype: "top-tier", cost: "mid", bestFor: "realistic multi-reference video" },
  },
  {
    id: "bytedance/seedance-2.0-fast",
    name: "Seedance 2.0 Fast",
    providerLabel: "ByteDance",
    provider: "bytedance",
    description: "Cheaper Seedance pass for iteration. 720p only.",
    resolutions: ["720p"],
    durationLabel: "4–15s",
    hasAudio: true,
    hint: { archetype: "balanced", cost: "mid", bestFor: "faster Seedance iteration drafts" },
  },
  {
    id: "kwaivgi/kling-v3.0-pro",
    name: "Kling v3.0 Pro",
    providerLabel: "Kuaishou",
    provider: "kuaishou",
    description: "Kuaishou's cinematic model with audio. 720p only.",
    resolutions: ["720p"],
    durationLabel: "3–15s",
    hasAudio: true,
    hint: { archetype: "top-tier", cost: "high", bestFor: "cinematic, multi-shot clips" },
  },
  {
    id: "alibaba/wan-3.0",
    name: "Wan 3.0",
    providerLabel: "Alibaba",
    provider: "alibaba",
    description: "Alibaba's newest video model with audio. Up to 30 seconds at 1080p.",
    resolutions: ["720p", "1080p"],
    durationLabel: "2–30s",
    hasAudio: true,
    hint: { archetype: "value", cost: "low", bestFor: "long budget clips with audio" },
  },
  {
    id: "alibaba/wan-2.7",
    name: "Wan 2.7",
    providerLabel: "Alibaba",
    provider: "alibaba",
    description: "Alibaba's versatile short-form video model with audio.",
    resolutions: ["720p", "1080p"],
    durationLabel: "2–10s",
    hasAudio: true,
    hint: { archetype: "value", cost: "low", bestFor: "controllable, budget, open" },
  },
] as const;

export const DEFAULT_VIDEO_MODEL_ID: VideoModelId = "google/veo-3.1-lite";
export const VIDEO_MODEL_IDS = VIDEO_MODELS.map((model) => model.id) as [VideoModelId, ...VideoModelId[]];

/**
 * Retired ids keep resolving to the closest surviving model so a stored user
 * preference is migrated instead of silently reset to the default.
 */
const LEGACY_VIDEO_MODEL_REPLACEMENTS: Readonly<Record<string, VideoModelId>> = {
  // OpenAI retires the Videos API and every sora-2 alias on 2026-09-24.
  "openai/sora-2-pro": "google/veo-3.1-fast",
  // Identical sizes, durations, keyframes and audio as the fast tier at 3.3x the price.
  "google/veo-3.1": "google/veo-3.1-fast",
  // hailuo-2.3 renders no vertical sizes and no audio.
  "minimax/hailuo-2.3": "alibaba/wan-2.7",
};

export type VideoModelOption = VideoModelDef & {
  label: string;
  lab: string;
  brand: VideoModelProvider;
};

export const VIDEO_MODEL_OPTIONS = VIDEO_MODELS.map((model) => ({
  ...model,
  label: model.name,
  lab: model.providerLabel,
  brand: model.provider,
})) as readonly VideoModelOption[];

export function getVideoModel(id: VideoModelId): VideoModelDef {
  const fallback = VIDEO_MODELS[0];
  if (!fallback) throw new Error("No video models configured");
  return VIDEO_MODELS.find((m) => m.id === id) ?? fallback;
}

export function isVideoModelId(value: unknown): value is VideoModelId {
  return typeof value === "string" && VIDEO_MODEL_IDS.includes(value as VideoModelId);
}

export function normalizeVideoModelId(value: unknown): VideoModelId {
  if (isVideoModelId(value)) return value;
  if (typeof value === "string" && value in LEGACY_VIDEO_MODEL_REPLACEMENTS) {
    return LEGACY_VIDEO_MODEL_REPLACEMENTS[value] ?? DEFAULT_VIDEO_MODEL_ID;
  }
  return DEFAULT_VIDEO_MODEL_ID;
}

// ---------------------------------------------------------------------------
// Video Studio inspector catalog
//
// The server falls back to the project default when `model` is empty/undefined
// (see `worker-engine/src/queue/video-generation-worker.ts` —
// `row.model ?? deps.videoGenModel` / `deps.imageGenModel`). An empty string here = "use project
// default" and is the rendered "Default" option.
//
// Drift gotcha: these labels are for users; the `value` is the wire string and
// MUST match what the worker accepts via OpenRouter.
// ---------------------------------------------------------------------------

/** Wire sentinel: an empty node model means "resolve the project default at run time". */
export const PROJECT_DEFAULT_MODEL_VALUE = "";
const PROJECT_DEFAULT_MODEL_LABEL = "Default (project)";

export interface VideoStudioModelOption {
  /** Empty string = "use the project default". */
  value: string;
  label: string;
}

export type VideoModelTier = "default" | "standard" | "premium";
export type VideoModelCostLevel = "low" | "medium" | "high";
export type VideoFrameImageKind = "first_frame" | "last_frame";

export interface VideoModelCapabilities {
  textToVideo: true;
  frameImages: ReadonlyArray<VideoFrameImageKind>;
  inputReferences: boolean;
  /** Null means no discrete provider duration set is declared in this catalog. */
  supportedDurationSeconds: ReadonlyArray<number> | null;
}

export interface RichVideoModelOption extends VideoStudioModelOption {
  tier: VideoModelTier;
  hint: string;
  estimatedCostLevel: VideoModelCostLevel;
  capabilities: VideoModelCapabilities;
}

function durationRange(from: number, to: number): ReadonlyArray<number> {
  return Array.from({ length: to - from + 1 }, (_, index) => from + index);
}

const VEO_DURATION_SECONDS = [4, 6, 8] as const;
const SEEDANCE_DURATION_SECONDS = durationRange(4, 15);
const KLING_DURATION_SECONDS = durationRange(3, 15);
const WAN_DURATION_SECONDS = durationRange(2, 10);
const WAN_3_DURATION_SECONDS = durationRange(2, 30);

const VIDEO_STUDIO_METADATA: Readonly<Record<VideoModelId, Omit<RichVideoModelOption, "value" | "label">>> = {
  "google/veo-3.1-lite": {
    tier: "standard",
    hint: "Good for fast draft clips.",
    estimatedCostLevel: "medium",
    capabilities: {
      textToVideo: true,
      frameImages: ["first_frame", "last_frame"],
      inputReferences: false,
      supportedDurationSeconds: VEO_DURATION_SECONDS,
    },
  },
  "google/veo-3.1-fast": {
    tier: "standard",
    hint: "Sharper Veo pass than Lite, with the same keyframe and audio support.",
    estimatedCostLevel: "medium",
    capabilities: {
      textToVideo: true,
      frameImages: ["first_frame", "last_frame"],
      inputReferences: false,
      supportedDurationSeconds: VEO_DURATION_SECONDS,
    },
  },
  "bytedance/seedance-2.5": {
    tier: "premium",
    hint: "Longer clips with reference control and audio. Up to 30 seconds at 720p.",
    estimatedCostLevel: "high",
    capabilities: {
      textToVideo: true,
      frameImages: ["first_frame", "last_frame"],
      inputReferences: true,
      supportedDurationSeconds: durationRange(4, 30),
    },
  },
  "bytedance/seedance-2.0": {
    tier: "premium",
    hint: "Highest-quality Seedance path. Slow and expensive; use for final comparison runs.",
    estimatedCostLevel: "high",
    capabilities: {
      textToVideo: true,
      frameImages: ["first_frame", "last_frame"],
      inputReferences: true,
      supportedDurationSeconds: SEEDANCE_DURATION_SECONDS,
    },
  },
  "bytedance/seedance-2.0-fast": {
    tier: "premium",
    hint: "Seedance iteration model. Fast caps output at 720p; still expensive, so use for careful test passes.",
    estimatedCostLevel: "high",
    capabilities: {
      textToVideo: true,
      frameImages: ["first_frame", "last_frame"],
      inputReferences: true,
      supportedDurationSeconds: SEEDANCE_DURATION_SECONDS,
    },
  },
  "kwaivgi/kling-v3.0-pro": {
    tier: "standard",
    hint: "Cinematic Kuaishou model with audio. Caps output at 720p.",
    estimatedCostLevel: "medium",
    capabilities: {
      textToVideo: true,
      frameImages: ["first_frame", "last_frame"],
      inputReferences: false,
      supportedDurationSeconds: KLING_DURATION_SECONDS,
    },
  },
  "alibaba/wan-3.0": {
    tier: "standard",
    hint: "Newest Wan model with audio for clips up to 30 seconds. Animates a first frame; no last frame.",
    estimatedCostLevel: "medium",
    capabilities: {
      textToVideo: true,
      frameImages: ["first_frame"],
      inputReferences: false,
      supportedDurationSeconds: WAN_3_DURATION_SECONDS,
    },
  },
  "alibaba/wan-2.7": {
    tier: "standard",
    hint: "Versatile model with audio for clips up to 10 seconds.",
    estimatedCostLevel: "medium",
    capabilities: {
      textToVideo: true,
      frameImages: ["first_frame", "last_frame"],
      inputReferences: false,
      supportedDurationSeconds: WAN_DURATION_SECONDS,
    },
  },
};

const PROJECT_DEFAULT_VIDEO_OPTION: RichVideoModelOption = {
  value: PROJECT_DEFAULT_MODEL_VALUE,
  label: PROJECT_DEFAULT_MODEL_LABEL,
  tier: "default",
  hint: "Uses the workspace default video model.",
  estimatedCostLevel: "medium",
  capabilities: {
    textToVideo: true,
    frameImages: ["first_frame"],
    inputReferences: false,
    supportedDurationSeconds: null,
  },
};

/**
 * An image node takes the edit path as soon as an upstream asset is connected
 * (`video-generation-worker.ts` -> `editImage`), and a model without edit support
 * throws there — after the job is claimed. Offering only edit-capable models
 * keeps that failure unreachable from the picker.
 */
export const IMAGE_GEN_MODELS: ReadonlyArray<VideoStudioModelOption> = [
  { value: PROJECT_DEFAULT_MODEL_VALUE, label: PROJECT_DEFAULT_MODEL_LABEL },
  ...IMAGE_MODELS.filter((model) => model.supportsEdit).map((model) => ({ value: model.id, label: model.name })),
];

export const VIDEO_GEN_MODELS: ReadonlyArray<RichVideoModelOption> = [
  PROJECT_DEFAULT_VIDEO_OPTION,
  ...VIDEO_MODELS.map((model) => ({
    value: model.id,
    label: model.name,
    ...VIDEO_STUDIO_METADATA[model.id],
  })),
];

export function getVideoStudioModelOption(value: string | null | undefined): RichVideoModelOption {
  const normalized = value ?? PROJECT_DEFAULT_MODEL_VALUE;
  return (
    VIDEO_GEN_MODELS.find((option) => option.value === normalized) ?? {
      value: normalized,
      label: normalized || PROJECT_DEFAULT_MODEL_LABEL,
      tier: normalized ? "standard" : "default",
      hint: normalized ? "Custom model configured on this node." : "Uses the workspace default video model.",
      estimatedCostLevel: "medium",
      capabilities: {
        textToVideo: true,
        frameImages: ["first_frame"],
        inputReferences: false,
        supportedDurationSeconds: null,
      },
    }
  );
}
