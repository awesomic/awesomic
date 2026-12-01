import type { VideoGraphEdge, VideoNodeType } from "../../api/video-studio";

export type PortKind = "text" | "image" | "clip";

// Mirrors worker-engine/src/api/routes/video-studio.ts NODE_OUTPUT / NODE_ACCEPTS.
// Drift = the server rejects an edge the client just rendered — silent bug.
export const NODE_OUTPUT: Record<VideoNodeType, PortKind | null> = {
  text_input: "text",
  image_input: "image",
  image_generation: "image",
  video_generation: "clip",
  clip_sequence: null,
};

export const NODE_ACCEPTS: Record<VideoNodeType, readonly PortKind[]> = {
  text_input: [],
  image_input: [],
  image_generation: ["text", "image"],
  video_generation: ["text", "image"],
  clip_sequence: ["clip"],
};

const TARGET_HANDLE_PORT: Record<VideoNodeType, Readonly<Record<string, PortKind>>> = {
  text_input: {},
  image_input: {},
  image_generation: {
    prompt: "text",
    reference: "image",
  },
  video_generation: {
    prompt: "text",
    first_frame: "image",
    last_frame: "image",
    reference: "image",
    image: "image",
  },
  clip_sequence: {
    clip: "clip",
  },
};

export interface ConnectionCandidate {
  source: string | null | undefined;
  target: string | null | undefined;
  sourceHandle?: string | null | undefined;
  targetHandle?: string | null | undefined;
}

export interface ConnectionContext {
  /** Lookup by node id — the canvas builds this from the current store nodes. */
  nodeTypeById: ReadonlyMap<string, VideoNodeType>;
  /** Already-committed edges — does NOT include the proposed candidate. */
  edges: readonly VideoGraphEdge[];
}

/** No outgoing edges, e.g. `clip_sequence` is a sink. */
export function isTerminalSource(nodeType: VideoNodeType): boolean {
  return NODE_OUTPUT[nodeType] === null;
}

export function isHandlePairCompatible(srcType: VideoNodeType, tgtType: VideoNodeType): boolean {
  const out = NODE_OUTPUT[srcType];
  if (out === null) return false;
  return NODE_ACCEPTS[tgtType].includes(out);
}

export function isTargetHandleCompatible(
  srcType: VideoNodeType,
  tgtType: VideoNodeType,
  targetHandle: string | null | undefined,
): boolean {
  const out = NODE_OUTPUT[srcType];
  if (out === null || !targetHandle) return false;
  return TARGET_HANDLE_PORT[tgtType][targetHandle] === out;
}

/**
 * DFS cycle check after adding `candidate`. Returns true when the resulting
 * graph stays acyclic. Mirrors `assertAcyclic` on the server — keep in sync.
 */
export function isAcyclicAfter(
  edges: readonly { sourceNodeId: string; targetNodeId: string }[],
  candidate: { source: string; target: string },
  nodeIds: Iterable<string>,
): boolean {
  const adjacency = new Map<string, string[]>();
  for (const id of nodeIds) adjacency.set(id, []);
  for (const e of edges) adjacency.get(e.sourceNodeId)?.push(e.targetNodeId);
  adjacency.get(candidate.source)?.push(candidate.target);

  const state = new Map<string, 0 | 1 | 2>();
  function visit(id: string): boolean {
    state.set(id, 1);
    for (const next of adjacency.get(id) ?? []) {
      const s = state.get(next) ?? 0;
      if (s === 1) return false;
      if (s === 0 && !visit(next)) return false;
    }
    state.set(id, 2);
    return true;
  }
  for (const id of adjacency.keys()) {
    if ((state.get(id) ?? 0) === 0 && !visit(id)) return false;
  }
  return true;
}

/**
 * Full client-side pre-validation of a proposed connection. Rejects self-loops,
 * unknown nodes, incompatible handle kinds, terminal-source nodes, and cycles.
 */
export function canConnect(candidate: ConnectionCandidate, ctx: ConnectionContext): boolean {
  const { source, target } = candidate;
  if (!source || !target) return false;
  if (source === target) return false;

  const srcType = ctx.nodeTypeById.get(source);
  const tgtType = ctx.nodeTypeById.get(target);
  if (!srcType || !tgtType) return false;

  if (isTerminalSource(srcType)) return false;
  if (!isHandlePairCompatible(srcType, tgtType)) return false;
  if (!isTargetHandleCompatible(srcType, tgtType, candidate.targetHandle)) return false;

  return isAcyclicAfter(ctx.edges, { source, target }, ctx.nodeTypeById.keys());
}
