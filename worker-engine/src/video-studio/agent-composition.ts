import { randomUUID } from "node:crypto";
import { getVideoModelCapabilities } from "../tools/imagegen/video-model-capabilities.ts";

export type AgentVideoNodeType =
  | "text_input"
  | "image_input"
  | "image_generation"
  | "video_generation"
  | "clip_sequence";

export interface AgentVideoCompositionShot {
  title?: string;
  prompt: string;
  model?: string;
  seconds?: number;
  firstKeyframePrompt?: string;
  lastKeyframePrompt?: string;
  referencePrompt?: string;
  firstImageAssetId?: string;
  lastImageAssetId?: string;
  referenceImageAssetIds?: readonly string[];
}

export interface AgentVideoCompositionNode {
  id: string;
  node_type: AgentVideoNodeType;
  position: { x: number; y: number };
  config: Record<string, unknown>;
}

export interface AgentVideoCompositionEdge {
  source_node_id: string;
  source_handle: string;
  target_node_id: string;
  target_handle: string;
}

export interface AgentVideoComposition {
  nodes: AgentVideoCompositionNode[];
  edges: AgentVideoCompositionEdge[];
  generationNodeIds: string[];
  clipSequenceNodeId: string;
  summary: AgentVideoCompositionSummary;
}

export interface AgentVideoCompositionSummary {
  shotCount: number;
  nodeCount: number;
  edgeCount: number;
  keyframeCount: number;
  referenceCount: number;
  compatibilityNotes: string[];
}

export interface AgentVideoCompositionInput {
  shots: readonly AgentVideoCompositionShot[];
  model?: string;
}

/**
 * Canvas layout grid. Every node card is a fixed `w-72` (288px) on `NodeCard`;
 * heights are runtime-measured by React Flow. A shot occupies three horizontal
 * lanes (first-frame / last-frame / reference) so nothing collides, and the
 * clip_sequence parks one full shot-stride past the last shot on the video row.
 * Old ad-hoc offsets put the sequence directly over a middle shot's Run controls
 * (clicks silently missed it); these constants keep every node rect disjoint for
 * 1–12 shots × 0–3 references (pinned by the layout property test).
 */
const NODE_CARD_WIDTH = 288; // Tailwind w-72 on NodeCard — the only card-width source.
const LANE_GAP_X = 60;
const LANE_STRIDE_X = NODE_CARD_WIDTH + LANE_GAP_X; // 348
const SHOT_STRIDE_X = 3 * LANE_STRIDE_X; // 1044 — lanes: first | last | reference
const TEXT_ROW_Y = 0;
const KEYFRAME_ROW_Y = 280;
const VIDEO_ROW_Y = 740;
const REFERENCE_STACK_STRIDE_Y = 420; // one image card tall + gap; stacked refs must not overlap

export function buildAgentVideoStudioComposition(
  input: AgentVideoCompositionInput,
  idFactory: () => string = randomUUID,
): AgentVideoComposition {
  if (input.shots.length === 0) throw new Error("at least one shot is required");

  const nodes: AgentVideoCompositionNode[] = [];
  const edges: AgentVideoCompositionEdge[] = [];
  const generationNodeIds: string[] = [];
  const sequenceId = idFactory();

  input.shots.forEach((shot, index) => {
    const prompt = shot.prompt.trim();
    if (!prompt) throw new Error(`shots[${index}].prompt is required`);

    const textId = idFactory();
    const shotLabel = shot.title?.trim() || `Shot ${index + 1}`;
    const baseX = index * SHOT_STRIDE_X;
    const imageSources: Array<{ id: string; targetHandle: "first_frame" | "last_frame" | "reference" }> = [];

    const firstKeyframePrompt = optionalPrompt(shot.firstKeyframePrompt);
    const lastKeyframePrompt = optionalPrompt(shot.lastKeyframePrompt);
    const referencePrompt = optionalPrompt(shot.referencePrompt);
    const firstImageAssetId = optionalPrompt(shot.firstImageAssetId);
    const lastImageAssetId = optionalPrompt(shot.lastImageAssetId);

    if (firstKeyframePrompt && firstImageAssetId) {
      throw new Error(`shots[${index}].firstKeyframePrompt cannot be combined with firstImageAssetId`);
    }
    if (lastKeyframePrompt && lastImageAssetId) {
      throw new Error(`shots[${index}].lastKeyframePrompt cannot be combined with lastImageAssetId`);
    }

    nodes.push({
      id: textId,
      node_type: "text_input",
      position: { x: baseX, y: TEXT_ROW_Y },
      config: { prompt, title: shotLabel },
    });

    addSingleImageSource({
      nodes,
      imageSources,
      idFactory,
      assetId: firstImageAssetId,
      prompt: firstKeyframePrompt,
      targetHandle: "first_frame",
      title: `${shotLabel} first keyframe`,
      position: { x: baseX, y: KEYFRAME_ROW_Y },
    });
    addSingleImageSource({
      nodes,
      imageSources,
      idFactory,
      assetId: lastImageAssetId,
      prompt: lastKeyframePrompt,
      targetHandle: "last_frame",
      title: `${shotLabel} last keyframe`,
      position: { x: baseX + LANE_STRIDE_X, y: KEYFRAME_ROW_Y },
    });
    addReferenceImageSources({
      nodes,
      imageSources,
      idFactory,
      prompt: referencePrompt,
      assetIds: shot.referenceImageAssetIds,
      title: `${shotLabel} reference image`,
      position: { x: baseX + 2 * LANE_STRIDE_X, y: KEYFRAME_ROW_Y },
    });

    const videoId = idFactory();
    generationNodeIds.push(videoId);
    nodes.push({
      id: videoId,
      node_type: "video_generation",
      position: { x: baseX, y: VIDEO_ROW_Y },
      config: videoNodeConfig(shot, input.model, prompt),
    });

    edges.push(
      {
        source_node_id: textId,
        source_handle: "out",
        target_node_id: videoId,
        target_handle: "prompt",
      },
      ...imageSources.map((source) => ({
        source_node_id: source.id,
        source_handle: "out",
        target_node_id: videoId,
        target_handle: source.targetHandle,
      })),
      {
        source_node_id: videoId,
        source_handle: "out",
        target_node_id: sequenceId,
        target_handle: "clip",
      },
    );
  });

  nodes.push({
    id: sequenceId,
    node_type: "clip_sequence",
    // One full shot-stride past the last shot on the video row — clears every
    // shot's reference lane (by LANE_GAP_X) so clips read left→right into it.
    position: { x: input.shots.length * SHOT_STRIDE_X, y: VIDEO_ROW_Y },
    config: { clipAssetIds: [] },
  });

  return {
    nodes,
    edges,
    generationNodeIds,
    clipSequenceNodeId: sequenceId,
    summary: buildSummary(input, nodes, edges),
  };
}

function videoNodeConfig(
  shot: AgentVideoCompositionShot,
  defaultModel: string | undefined,
  prompt: string,
): Record<string, unknown> {
  const config: Record<string, unknown> = { prompt };
  const model = shot.model ?? defaultModel;
  if (model) config.model = model;
  if (typeof shot.seconds === "number") config.seconds = shot.seconds;
  return config;
}

function optionalPrompt(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function addSingleImageSource(args: {
  nodes: AgentVideoCompositionNode[];
  imageSources: Array<{ id: string; targetHandle: "first_frame" | "last_frame" | "reference" }>;
  idFactory: () => string;
  assetId: string | null;
  prompt: string | null;
  targetHandle: "first_frame" | "last_frame";
  title: string;
  position: { x: number; y: number };
}): void {
  if (args.assetId) {
    const id = args.idFactory();
    args.nodes.push({
      id,
      node_type: "image_input",
      position: args.position,
      config: { assetId: args.assetId, assetLabel: args.title },
    });
    args.imageSources.push({ id, targetHandle: args.targetHandle });
    return;
  }
  if (!args.prompt) return;
  const id = args.idFactory();
  args.nodes.push({
    id,
    node_type: "image_generation",
    position: args.position,
    config: { prompt: args.prompt, title: args.title, outputRole: args.targetHandle },
  });
  args.imageSources.push({ id, targetHandle: args.targetHandle });
}

function addReferenceImageSources(args: {
  nodes: AgentVideoCompositionNode[];
  imageSources: Array<{ id: string; targetHandle: "first_frame" | "last_frame" | "reference" }>;
  idFactory: () => string;
  prompt: string | null;
  assetIds: readonly string[] | undefined;
  title: string;
  position: { x: number; y: number };
}): void {
  const assetIds = (args.assetIds ?? []).map(optionalPrompt).filter((assetId): assetId is string => assetId != null);
  assetIds.forEach((assetId, index) => {
    const id = args.idFactory();
    args.nodes.push({
      id,
      node_type: "image_input",
      position: { x: args.position.x, y: args.position.y + index * REFERENCE_STACK_STRIDE_Y },
      config: { assetId, assetLabel: assetIds.length === 1 ? args.title : `${args.title} ${index + 1}` },
    });
    args.imageSources.push({ id, targetHandle: "reference" });
  });
  if (!args.prompt) return;
  const id = args.idFactory();
  args.nodes.push({
    id,
    node_type: "image_generation",
    position: { x: args.position.x, y: args.position.y + assetIds.length * REFERENCE_STACK_STRIDE_Y },
    config: { prompt: args.prompt, title: args.title, outputRole: "reference" },
  });
  args.imageSources.push({ id, targetHandle: "reference" });
}

function buildSummary(
  input: AgentVideoCompositionInput,
  nodes: AgentVideoCompositionNode[],
  edges: AgentVideoCompositionEdge[],
): AgentVideoCompositionSummary {
  const notes: string[] = [];
  let keyframeCount = 0;
  let referenceCount = 0;

  input.shots.forEach((shot, index) => {
    const firstFrame = Boolean(optionalPrompt(shot.firstKeyframePrompt) || optionalPrompt(shot.firstImageAssetId));
    const lastFrame = Boolean(optionalPrompt(shot.lastKeyframePrompt) || optionalPrompt(shot.lastImageAssetId));
    const references =
      Boolean(optionalPrompt(shot.referencePrompt)) ||
      (shot.referenceImageAssetIds ?? []).some((assetId) => optionalPrompt(assetId) != null);

    if (firstFrame) keyframeCount += 1;
    if (lastFrame) keyframeCount += 1;
    if (references) {
      referenceCount += (shot.referenceImageAssetIds ?? []).filter((assetId) => optionalPrompt(assetId) != null).length;
      if (optionalPrompt(shot.referencePrompt)) referenceCount += 1;
    }

    notes.push(
      ...compatibilityNotesForShot(index, shot.model ?? input.model ?? "", { firstFrame, lastFrame, references }),
    );
  });

  return {
    shotCount: input.shots.length,
    nodeCount: nodes.length,
    edgeCount: edges.length,
    keyframeCount,
    referenceCount,
    compatibilityNotes: notes,
  };
}

function compatibilityNotesForShot(
  index: number,
  model: string,
  input: { firstFrame: boolean; lastFrame: boolean; references: boolean },
): string[] {
  const capabilities = getVideoModelCapabilities(model);
  const modelLabel = model || "default video model";
  const shotLabel = `Shot ${index + 1}`;
  const unsupported: string[] = [];
  if (input.firstFrame && !capabilities.frameImages.includes("first_frame")) {
    unsupported.push(`${shotLabel}: ${modelLabel} does not support first-frame image input.`);
  }
  if (input.lastFrame && !capabilities.frameImages.includes("last_frame")) {
    unsupported.push(`${shotLabel}: ${modelLabel} does not support last-frame image input.`);
  }
  if (input.references && !capabilities.inputReferences) {
    unsupported.push(`${shotLabel}: ${modelLabel} does not support reference image input.`);
  }
  if (unsupported.length > 0) return unsupported;

  const supportedInputs = [
    input.firstFrame ? "first-frame" : null,
    input.lastFrame ? "last-frame" : null,
    input.references ? "reference" : null,
  ].filter((value): value is string => value != null);
  if (supportedInputs.length === 0) return [];
  const joined =
    supportedInputs.length === 1
      ? `${supportedInputs[0]} image`
      : `${supportedInputs.slice(0, -1).join(", ")}, and ${supportedInputs.at(-1)} image`;
  return [`${shotLabel}: ${modelLabel} supports ${joined} inputs.`];
}
