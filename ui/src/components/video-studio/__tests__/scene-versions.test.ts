import { describe, expect, it } from "bun:test";
import type { VideoAsset, VideoGraphEdge, VideoGraphNode } from "../../../api/video-studio";
import { takesByScene } from "../scene-versions";

const node = (id: string): VideoGraphNode => ({
  id,
  nodeType: "video_generation",
  position: { x: 0, y: 0 },
  config: {},
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
});

const seq = (clipAssetIds: string[]): VideoGraphNode => ({
  id: "seq",
  nodeType: "clip_sequence",
  position: { x: 0, y: 0 },
  config: { clipAssetIds },
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
});

const edge = (source: string): VideoGraphEdge => ({
  id: `e-${source}`,
  sourceNodeId: source,
  sourceHandle: "out",
  targetNodeId: "seq",
  targetHandle: "clip",
});

const asset = (id: string, nodeId: string | null, createdAt: string): VideoAsset => ({
  id,
  nodeId,
  kind: "generated_clip",
  variantGroupId: null,
  storagePath: `k/${id}.mp4`,
  mimeType: "video/mp4",
  sizeBytes: 1024,
  width: null,
  height: null,
  durationSeconds: null,
  metadata: {},
  createdAt,
});

describe("takesByScene", () => {
  it("groups takes per scene; marks the selected one; newest-first", () => {
    const scenes = takesByScene({
      nodes: [node("a"), node("b"), seq(["a1", "b2"])],
      edges: [edge("a"), edge("b")],
      assets: [asset("a1", "a", "1"), asset("b1", "b", "1"), asset("b2", "b", "2")],
    });
    expect(scenes).toEqual([
      { sceneNodeId: "a", selectedAssetId: "a1", takes: [asset("a1", "a", "1")] },
      { sceneNodeId: "b", selectedAssetId: "b2", takes: [asset("b2", "b", "2"), asset("b1", "b", "1")] },
    ]);
  });

  it("scene order follows the clip_sequence selected order", () => {
    const scenes = takesByScene({
      nodes: [node("a"), node("b"), seq(["b1", "a1"])],
      edges: [edge("a"), edge("b")],
      assets: [asset("a1", "a", "1"), asset("b1", "b", "1")],
    });
    expect(scenes.map((s) => s.sceneNodeId)).toEqual(["b", "a"]);
  });

  it("a single-take scene has one take and defaults its selection to that take", () => {
    const scenes = takesByScene({
      nodes: [node("a"), seq([])],
      edges: [edge("a")],
      assets: [asset("a1", "a", "1")],
    });
    expect(scenes).toEqual([{ sceneNodeId: "a", selectedAssetId: "a1", takes: [asset("a1", "a", "1")] }]);
  });

  it("does not expose wired shots as assembly scenes before a generated take exists", () => {
    const scenes = takesByScene({
      nodes: [node("a"), node("b"), seq([])],
      edges: [edge("a"), edge("b")],
      assets: [],
    });

    expect(scenes).toEqual([]);
  });

  it("ignores dangling selected ids, unwired-node takes, and orphan assets", () => {
    const scenes = takesByScene({
      nodes: [node("a"), node("b"), seq(["ghost", "a1"])],
      edges: [edge("a")], // node "b" is not wired into the sequence
      assets: [asset("a1", "a", "1"), asset("b1", "b", "1"), asset("orphan", null, "1")],
    });
    expect(scenes).toEqual([{ sceneNodeId: "a", selectedAssetId: "a1", takes: [asset("a1", "a", "1")] }]);
  });
});
