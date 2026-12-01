import type { VideoGraphEdge } from "../../../api/video-studio";

export type ImageGenerationMode = "text-to-image" | "image-to-image";
export type VideoGenerationMode = "text-to-video" | "image-to-video" | "keyframed-video" | "reference-guided-video";
export type VideoFrameImageKind = "first_frame" | "last_frame";
export type VideoInputSlot = VideoFrameImageKind | "reference";

export interface VideoModelInputCapabilities {
  textToVideo: true;
  frameImages: ReadonlyArray<VideoFrameImageKind>;
  inputReferences: boolean;
}

export interface VideoGenerationInputs {
  hasPrompt: boolean;
  hasFirstFrame: boolean;
  hasLastFrame: boolean;
  hasReference: boolean;
}

export interface VideoGenerationRunContext {
  modelLabel?: string;
  capabilities?: VideoModelInputCapabilities;
}

const SLOT_LABELS: Record<VideoInputSlot, string> = {
  first_frame: "first keyframe",
  last_frame: "last keyframe",
  reference: "reference image",
};

export function hasIncomingHandle(edges: readonly VideoGraphEdge[], nodeId: string, handle: string): boolean {
  for (const e of edges) {
    if (e.targetNodeId === nodeId && e.targetHandle === handle) return true;
  }
  return false;
}

export function imageGenerationMode(inputs: { hasPrompt: boolean; hasReference: boolean }): ImageGenerationMode {
  return inputs.hasReference ? "image-to-image" : "text-to-image";
}

export function videoGenerationMode(inputs: VideoGenerationInputs): VideoGenerationMode {
  if (inputs.hasFirstFrame && inputs.hasLastFrame) return "keyframed-video";
  if (inputs.hasFirstFrame || inputs.hasLastFrame) return "image-to-video";
  if (inputs.hasReference) return "reference-guided-video";
  return "text-to-video";
}

export function imageGenerationRunBlocker(inputs: {
  hasPrompt: boolean;
  hasReference: boolean;
  hasEmbeddedPrompt?: boolean;
}): string | null {
  if (!inputs.hasPrompt && !inputs.hasEmbeddedPrompt) return "Connect a text prompt or add a prompt in the node.";
  return null;
}

export function isVideoInputSlotSupported(capabilities: VideoModelInputCapabilities, slot: VideoInputSlot): boolean {
  if (slot === "reference") return capabilities.inputReferences;
  return capabilities.frameImages.includes(slot);
}

export function unsupportedVideoInputLabels(
  inputs: VideoGenerationInputs,
  capabilities: VideoModelInputCapabilities,
): string[] {
  const connectedSlots: VideoInputSlot[] = [];
  if (inputs.hasFirstFrame) connectedSlots.push("first_frame");
  if (inputs.hasLastFrame) connectedSlots.push("last_frame");
  if (inputs.hasReference) connectedSlots.push("reference");

  return connectedSlots
    .filter((slot) => !isVideoInputSlotSupported(capabilities, slot))
    .map((slot) => SLOT_LABELS[slot]);
}

export function formatVideoInputList(labels: readonly string[]): string {
  if (labels.length === 0) return "";
  if (labels.length === 1) return labels[0] ?? "";
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(", ")}, and ${labels[labels.length - 1]}`;
}

export function videoGenerationRunBlocker(
  inputs: VideoGenerationInputs,
  context: VideoGenerationRunContext = {},
): string | null {
  if (!inputs.hasPrompt) return "Connect a motion prompt to run.";

  if (context.capabilities) {
    const unsupported = unsupportedVideoInputLabels(inputs, context.capabilities);
    if (unsupported.length > 0) {
      const modelLabel = context.modelLabel ?? "Selected model";
      const unsupportedList = formatVideoInputList(unsupported);
      const promptOnly =
        context.capabilities.frameImages.length === 0 && context.capabilities.inputReferences === false;

      if (promptOnly) {
        return `${modelLabel} is prompt-only. Disconnect ${unsupportedList}, or switch to a compatible video model for keyframe or reference-guided shots.`;
      }

      return `${modelLabel} does not support ${unsupportedList}. Switch to a compatible video model or disconnect unsupported inputs.`;
    }
  }

  return null;
}
