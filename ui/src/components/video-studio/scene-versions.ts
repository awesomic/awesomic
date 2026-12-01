import type { VideoAsset, VideoGraphEdge, VideoGraphNode } from "../../api/video-studio";

export interface SceneTakes {
  sceneNodeId: string;
  selectedAssetId: string | null;
  takes: VideoAsset[]; // newest-first
}

/**
 * Group a project's generated clips into per-scene takes. A scene is one
 * `video_generation` node wired into the single `clip_sequence`; its takes are
 * every `generated_clip` asset on that node (re-runs + revisions), newest-first.
 * The selected take is the one this scene contributes to `config.clipAssetIds`,
 * defaulting to the latest take. Scenes are returned in the sequence's order.
 */
export function takesByScene(args: {
  nodes: readonly VideoGraphNode[];
  edges: readonly VideoGraphEdge[];
  assets: readonly VideoAsset[];
}): SceneTakes[] {
  const sequence = args.nodes.find((n) => n.nodeType === "clip_sequence");
  const rawIds = (sequence?.config as { clipAssetIds?: unknown } | undefined)?.clipAssetIds;
  const selectedIds = Array.isArray(rawIds) ? rawIds.filter((x): x is string => typeof x === "string") : [];

  const videoNodeIds = new Set(args.nodes.filter((n) => n.nodeType === "video_generation").map((n) => n.id));
  const wired = new Set(
    args.edges
      .filter((e) => e.targetNodeId === sequence?.id && e.targetHandle === "clip" && videoNodeIds.has(e.sourceNodeId))
      .map((e) => e.sourceNodeId),
  );

  const takesByNode = new Map<string, VideoAsset[]>();
  for (const a of args.assets) {
    if (a.kind !== "generated_clip" || !a.nodeId || !wired.has(a.nodeId)) continue;
    const list = takesByNode.get(a.nodeId) ?? [];
    list.push(a);
    takesByNode.set(a.nodeId, list);
  }

  const selectedByNode = new Map<string, string>();
  for (const id of selectedIds) {
    const owner = args.assets.find((a) => a.id === id)?.nodeId;
    if (owner && !selectedByNode.has(owner)) selectedByNode.set(owner, id);
  }

  // Order completed scenes by the selected clipAssetIds order; append any wired
  // scene with a generated take that is not yet represented in the selection.
  // A graph edge alone is only a planned shot, not an assembled scene.
  const orderedNodeIds = selectedIds
    .map((id) => args.assets.find((a) => a.id === id)?.nodeId)
    .filter((x): x is string => !!x && wired.has(x) && (takesByNode.get(x)?.length ?? 0) > 0);
  for (const id of wired) {
    if ((takesByNode.get(id)?.length ?? 0) > 0 && !orderedNodeIds.includes(id)) orderedNodeIds.push(id);
  }

  return orderedNodeIds.map((sceneNodeId) => {
    const takes = (takesByNode.get(sceneNodeId) ?? []).slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const selectedAssetId = selectedByNode.get(sceneNodeId) ?? takes[0]?.id ?? null;
    return { sceneNodeId, selectedAssetId, takes };
  });
}
