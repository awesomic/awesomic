import type { VideoGraphEdge, VideoGraphNode, VideoNodeType } from "../../api/video-studio";
import { type ConnectionContext, canConnect } from "./canvas-connection";

const NODE_TYPE_LABEL: Record<VideoNodeType, string> = {
  text_input: "Text input",
  image_input: "Image input",
  image_generation: "Image generation",
  video_generation: "Video generation",
  clip_sequence: "Clip sequence",
};

const OUTPUT_PORT_LABEL: Record<Exclude<VideoNodeType, "clip_sequence">, string> = {
  text_input: "Text output",
  image_input: "Image output",
  image_generation: "Image output",
  video_generation: "Clip output",
};

const TARGET_PORTS: Record<VideoNodeType, ReadonlyArray<{ id: string; label: string }>> = {
  text_input: [],
  image_input: [],
  image_generation: [
    { id: "prompt", label: "Prompt input" },
    { id: "reference", label: "Reference image input" },
  ],
  video_generation: [
    { id: "prompt", label: "Motion prompt input" },
    { id: "first_frame", label: "First keyframe input" },
    { id: "last_frame", label: "Last keyframe input" },
    { id: "reference", label: "Reference image input" },
  ],
  clip_sequence: [{ id: "clip", label: "Clip input" }],
};

export interface KeyboardConnectionOption {
  /** Stable form value only; the user-facing label never exposes node ids. */
  id: string;
  sourceNodeId: string;
  sourceHandle: "out";
  targetNodeId: string;
  targetHandle: string;
  label: string;
}

export function videoNodeDisplayName(node: VideoGraphNode): string {
  const type = NODE_TYPE_LABEL[node.nodeType];
  const title = typeof node.config.title === "string" ? node.config.title.trim() : "";
  return title ? `${title} (${type})` : type;
}

export function connectionDisplayLabel(
  edge: Pick<VideoGraphEdge, "sourceNodeId" | "targetNodeId" | "targetHandle">,
  nodes: readonly VideoGraphNode[],
): string {
  const source = nodes.find((node) => node.id === edge.sourceNodeId);
  const target = nodes.find((node) => node.id === edge.targetNodeId);
  if (!source || source.nodeType === "clip_sequence" || !target) return "Connected video nodes";
  const targetPort = TARGET_PORTS[target.nodeType].find((port) => port.id === edge.targetHandle);
  return `${videoNodeDisplayName(source)}, ${OUTPUT_PORT_LABEL[source.nodeType]} → ${videoNodeDisplayName(target)}, ${targetPort?.label ?? "Input"}`;
}

/**
 * Derive every pointer-equivalent connection involving the selected node.
 * `canConnect` remains the authority for port compatibility and cycles; this
 * helper only turns the valid candidates into a semantic keyboard menu.
 */
export function keyboardConnectionOptions(
  selectedNodeId: string,
  nodes: readonly VideoGraphNode[],
  edges: readonly VideoGraphEdge[],
): KeyboardConnectionOption[] {
  if (!nodes.some((node) => node.id === selectedNodeId)) return [];
  const nodeTypeById = new Map(nodes.map((node) => [node.id, node.nodeType]));
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const context: ConnectionContext = { nodeTypeById, edges };
  const options: KeyboardConnectionOption[] = [];

  for (const source of nodes) {
    if (source.nodeType === "clip_sequence") continue;
    for (const target of nodes) {
      if (source.id !== selectedNodeId && target.id !== selectedNodeId) continue;
      for (const targetPort of TARGET_PORTS[target.nodeType]) {
        const candidate = {
          source: source.id,
          sourceHandle: "out",
          target: target.id,
          targetHandle: targetPort.id,
        } as const;
        if (!canConnect(candidate, context)) continue;
        if (
          edges.some(
            (edge) =>
              edge.sourceNodeId === source.id &&
              edge.sourceHandle === candidate.sourceHandle &&
              edge.targetNodeId === target.id &&
              edge.targetHandle === targetPort.id,
          )
        ) {
          continue;
        }
        const targetNode = nodeById.get(target.id);
        if (!targetNode) continue;
        options.push({
          id: `${source.id}:out>${target.id}:${targetPort.id}`,
          sourceNodeId: source.id,
          sourceHandle: "out",
          targetNodeId: target.id,
          targetHandle: targetPort.id,
          label: `${videoNodeDisplayName(source)}, ${OUTPUT_PORT_LABEL[source.nodeType]} → ${videoNodeDisplayName(targetNode)}, ${targetPort.label}`,
        });
      }
    }
  }

  return options;
}
