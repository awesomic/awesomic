import { buildVideoRequestBody, type VideoGenerateParams } from "../tools/imagegen/openrouter-video-client.ts";
import { getVideoModelCapabilities } from "../tools/imagegen/video-model-capabilities.ts";

export type ConstructionShotPhase = "empty_lot" | "foundation_framing" | "exterior_landscape" | "finished_reveal";
export type ConstructionShotMode = "prompt_only" | "rich_inputs";

export interface ConstructionKeyframePromptIdeas {
  firstFrame: string;
  lastFrame: string;
  inputReferences: readonly string[];
}

export interface ConstructionShot {
  phase: ConstructionShotPhase;
  title: string;
  prompt: string;
  transitionGuidance: string;
  keyframePromptIdeas: ConstructionKeyframePromptIdeas;
  seconds: number;
  aspectRatio: "9:16";
  width: 1080;
  height: 1920;
}

export interface ConstructionShotAssetUrls {
  firstFrameUrl?: string;
  lastFrameUrl?: string;
  inputReferenceUrls?: readonly string[];
}

export type ConstructionShotAssetUrlMap = Partial<Record<ConstructionShotPhase, ConstructionShotAssetUrls>>;

export interface ConstructionShotInputPlan {
  firstFrame?: string;
  lastFrame?: string;
  inputReferences: readonly string[];
}

export interface ConstructionShotVideoPlan {
  mode: ConstructionShotMode;
  inputPlan: ConstructionShotInputPlan;
  videoParams: VideoGenerateParams;
}

export interface ConstructionHarnessReportShot extends ConstructionShot {
  index: number;
  mode: ConstructionShotMode;
  inputPlan: ConstructionShotInputPlan;
  payloadShape: Record<string, unknown>;
  estimatedCostUsd: number;
}

export interface ConstructionManualChecklistItem {
  phase: ConstructionShotPhase;
  title: string;
  beforeGenerating: readonly string[];
  wiringChecks: readonly string[];
  qualityChecks: readonly string[];
}

export interface ConstructionHarnessReport {
  live: boolean;
  model: string;
  provider: "openrouter";
  dimensions: { width: 1080; height: 1920; aspectRatio: "9:16"; size: "1080x1920" };
  providerKnobs: {
    baseUrl: "https://openrouter.ai/api/v1";
    timeoutMs: number;
    pollIntervalMs: number;
    dollarsPerMillionTokens: number;
  };
  totalEstimatedCostUsd: number;
  shots: readonly ConstructionHarnessReportShot[];
  manualChecklist: readonly ConstructionManualChecklistItem[];
}

const DEFAULT_MODEL = "bytedance/seedance-2.0-fast";
const SIZE = "1080x1920";
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_TIMEOUT_MS = 900_000;
const DEFAULT_POLL_INTERVAL_MS = 10_000;
const DEFAULT_DOLLARS_PER_MILLION_TOKENS = 7;

export const CONSTRUCTION_STORYBOARD: readonly ConstructionShot[] = [
  {
    phase: "empty_lot",
    title: "Empty Lot Hook",
    prompt:
      "viral TikTok-style vertical construction transformation, muddy empty residential lot before construction, survey flags, compact excavator tracks, cinematic drone push-in, realistic daylight, satisfying before-and-after pacing, no text, no logos, no people",
    transitionGuidance:
      "Start with a clean empty-yard hook and end on ground stakes and machine tracks so the next shot can plausibly raise the foundation.",
    keyframePromptIdeas: {
      firstFrame:
        "vertical 9:16 photo-real empty muddy suburban lot, survey flags, overcast daylight, stable drone angle, construction-ready ground",
      lastFrame:
        "vertical 9:16 photo-real lot with excavation marks, compacted dirt, foundation chalk lines, construction equipment tracks",
      inputReferences: [
        "aerial construction-site composition reference",
        "muddy excavation texture reference",
        "suburban modern home footprint reference",
      ],
    },
    seconds: 4,
    aspectRatio: "9:16",
    width: 1080,
    height: 1920,
  },
  {
    phase: "foundation_framing",
    title: "Foundation And Framing Rise",
    prompt:
      "viral TikTok-style vertical construction timelapse, concrete foundation forms appear and modern house framing rises fast on the same lot, realistic machinery motion, satisfying snap transitions, stable drone camera, construction progress, no text, no logos",
    transitionGuidance:
      "Match the lot angle from shot one, then accelerate foundation pour, slab, and framing into a clear mid-build silhouette.",
    keyframePromptIdeas: {
      firstFrame:
        "vertical 9:16 photo-real construction foundation forms on muddy lot, rebar, concrete edges, same drone viewpoint",
      lastFrame:
        "vertical 9:16 photo-real modern house wood framing, roof trusses visible, foundation complete, clean construction site",
      inputReferences: [
        "foundation and framing construction sequence reference",
        "modern wood framing reference",
        "same-lot continuity reference",
      ],
    },
    seconds: 4,
    aspectRatio: "9:16",
    width: 1080,
    height: 1920,
  },
  {
    phase: "exterior_landscape",
    title: "Exterior Shell And Landscape",
    prompt:
      "viral TikTok-style vertical construction build clip, modern exterior shell completes while windows, siding, paths, lawn, and landscaping form around the house, crisp material realism, satisfying fast build motion, drone orbit, no text, no logos",
    transitionGuidance:
      "Carry the framed silhouette into a finished shell, then reveal landscaping as quick layered additions that feel physically grounded.",
    keyframePromptIdeas: {
      firstFrame:
        "vertical 9:16 photo-real modern house exterior mid-construction, unfinished siding, visible pathways being installed",
      lastFrame:
        "vertical 9:16 photo-real modern house exterior with fresh lawn, clean paths, young landscaping, windows installed",
      inputReferences: [
        "modern facade material palette reference",
        "landscape installation reference",
        "clean construction reveal reference",
      ],
    },
    seconds: 4,
    aspectRatio: "9:16",
    width: 1080,
    height: 1920,
  },
  {
    phase: "finished_reveal",
    title: "Finished Home Reveal",
    prompt:
      "viral TikTok-style vertical construction final reveal, finished luxury modern home with clean garden, pool patio, warm golden hour light, smooth drone pullback, premium real-estate transformation, satisfying completed build, no text, no logos, no people",
    transitionGuidance:
      "Begin from the landscaped exterior and finish with a polished golden-hour pullback that feels like the payoff frame for a short-form build video.",
    keyframePromptIdeas: {
      firstFrame:
        "vertical 9:16 photo-real modern home exterior nearly complete, clean garden, subtle construction traces, golden hour starting",
      lastFrame:
        "vertical 9:16 photo-real finished luxury modern home, pool patio, manicured garden, warm golden hour, drone pullback composition",
      inputReferences: [
        "luxury modern home reveal reference",
        "golden hour real-estate lighting reference",
        "pool patio and manicured landscape reference",
      ],
    },
    seconds: 5,
    aspectRatio: "9:16",
    width: 1080,
    height: 1920,
  },
];

const PLACEHOLDER_ASSETS: Record<ConstructionShotPhase, Required<ConstructionShotAssetUrls>> = {
  empty_lot: {
    firstFrameUrl: "https://example.invalid/video-harness/empty-lot-first.png",
    lastFrameUrl: "https://example.invalid/video-harness/empty-lot-last.png",
    inputReferenceUrls: [
      "https://example.invalid/video-harness/site-texture-reference.png",
      "https://example.invalid/video-harness/aerial-composition-reference.png",
    ],
  },
  foundation_framing: {
    firstFrameUrl: "https://example.invalid/video-harness/foundation-first.png",
    lastFrameUrl: "https://example.invalid/video-harness/framing-last.png",
    inputReferenceUrls: [
      "https://example.invalid/video-harness/framing-reference.png",
      "https://example.invalid/video-harness/foundation-reference.png",
    ],
  },
  exterior_landscape: {
    firstFrameUrl: "https://example.invalid/video-harness/exterior-first.png",
    lastFrameUrl: "https://example.invalid/video-harness/landscape-last.png",
    inputReferenceUrls: [
      "https://example.invalid/video-harness/facade-reference.png",
      "https://example.invalid/video-harness/landscape-reference.png",
    ],
  },
  finished_reveal: {
    firstFrameUrl: "https://example.invalid/video-harness/reveal-first.png",
    lastFrameUrl: "https://example.invalid/video-harness/reveal-last.png",
    inputReferenceUrls: [
      "https://example.invalid/video-harness/luxury-home-reference.png",
      "https://example.invalid/video-harness/golden-hour-reference.png",
    ],
  },
};

export function getConstructionHarnessDefaults(): {
  model: string;
  providerKnobs: ConstructionHarnessReport["providerKnobs"];
} {
  return {
    model: DEFAULT_MODEL,
    providerKnobs: {
      baseUrl: OPENROUTER_BASE_URL,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      dollarsPerMillionTokens: DEFAULT_DOLLARS_PER_MILLION_TOKENS,
    },
  };
}

export function getConstructionShotPlaceholderAssets(shot: ConstructionShot): Required<ConstructionShotAssetUrls> {
  return PLACEHOLDER_ASSETS[shot.phase];
}

export function buildConstructionShotVideoParams(
  shot: ConstructionShot,
  input: { model: string; assetUrls?: ConstructionShotAssetUrls },
): ConstructionShotVideoPlan {
  const capabilities = getVideoModelCapabilities(input.model);
  const assets = input.assetUrls ?? getConstructionShotPlaceholderAssets(shot);
  const inputPlan: ConstructionShotInputPlan = { inputReferences: [] };
  const videoParams: VideoGenerateParams = {
    prompt: shot.prompt,
    seconds: shot.seconds,
    size: SIZE,
  };

  if (assets.firstFrameUrl && capabilities.frameImages.includes("first_frame")) {
    videoParams.firstFrameUrl = assets.firstFrameUrl;
    inputPlan.firstFrame = assets.firstFrameUrl;
  }
  if (assets.lastFrameUrl && capabilities.frameImages.includes("last_frame")) {
    videoParams.lastFrameUrl = assets.lastFrameUrl;
    inputPlan.lastFrame = assets.lastFrameUrl;
  }
  if (assets.inputReferenceUrls?.length && capabilities.inputReferences) {
    const inputReferences = assets.inputReferenceUrls.filter((url) => url.length > 0);
    videoParams.referenceImageUrls = [...inputReferences];
    inputPlan.inputReferences = inputReferences;
  }

  const mode =
    videoParams.firstFrameUrl || videoParams.lastFrameUrl || videoParams.referenceImageUrls?.length
      ? "rich_inputs"
      : "prompt_only";

  return { mode, inputPlan, videoParams };
}

export function estimateOpenRouterVideoCostUsd(input: {
  width: number;
  height: number;
  seconds: number;
  dollarsPerMillionTokens: number;
}): number {
  const tokens = (input.width * input.height * input.seconds * 24) / 1024;
  return (tokens / 1_000_000) * input.dollarsPerMillionTokens;
}

export function makeConstructionHarnessManualChecklist(): readonly ConstructionManualChecklistItem[] {
  return CONSTRUCTION_STORYBOARD.map((shot) => ({
    phase: shot.phase,
    title: shot.title,
    beforeGenerating: [
      "Connect first keyframe, last keyframe, and at least one reference image before running Seedance.",
      "Confirm the selected model supports first/last keyframes and reference images.",
    ],
    wiringChecks: [
      "The generated request includes frame_images for first_frame and last_frame.",
      "The generated request includes input_references, not reference_images.",
    ],
    qualityChecks: [
      `The shot starts near the intended first keyframe: ${shot.keyframePromptIdeas.firstFrame}`,
      `The shot lands near the intended last keyframe: ${shot.keyframePromptIdeas.lastFrame}`,
      `The transition matches the planned continuity: ${shot.transitionGuidance}`,
      "If wiring checks pass but continuity fails, treat it as likely model limitation or prompt refinement work.",
    ],
  }));
}

export function makeConstructionHarnessReport(input: {
  model?: string | null;
  live?: boolean;
  dollarsPerMillionTokens?: number;
  assetUrlsByPhase?: ConstructionShotAssetUrlMap;
  usePlaceholderAssets?: boolean;
}): ConstructionHarnessReport {
  const defaults = getConstructionHarnessDefaults();
  const model = input.model || defaults.model;
  const live = input.live === true;
  const dollarsPerMillionTokens = input.dollarsPerMillionTokens ?? defaults.providerKnobs.dollarsPerMillionTokens;

  const shots = CONSTRUCTION_STORYBOARD.map((shot, index): ConstructionHarnessReportShot => {
    const assetUrls = input.assetUrlsByPhase?.[shot.phase] ?? (input.usePlaceholderAssets === false ? {} : undefined);
    const plan = buildConstructionShotVideoParams(shot, { model, assetUrls });
    const payloadShape = buildVideoRequestBody(plan.videoParams, { model });
    return {
      ...shot,
      index,
      mode: plan.mode,
      inputPlan: plan.inputPlan,
      payloadShape,
      estimatedCostUsd: estimateOpenRouterVideoCostUsd({
        width: shot.width,
        height: shot.height,
        seconds: shot.seconds,
        dollarsPerMillionTokens,
      }),
    };
  });

  return {
    live,
    model,
    provider: "openrouter",
    dimensions: { width: 1080, height: 1920, aspectRatio: "9:16", size: SIZE },
    providerKnobs: {
      ...defaults.providerKnobs,
      dollarsPerMillionTokens,
    },
    totalEstimatedCostUsd: shots.reduce((sum, shot) => sum + shot.estimatedCostUsd, 0),
    shots,
    manualChecklist: makeConstructionHarnessManualChecklist(),
  };
}
