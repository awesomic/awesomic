// biome-ignore-all lint/style/noRestrictedImports: bun test does not resolve @/ in this page-level unit test.
import { describe, expect, it } from "bun:test";
import type { VideoAsset, VideoGraphNode } from "../../api/video-studio";
import {
  derivePlayerClips,
  evaluateExportGate,
  isVideoStudioShortcutInScope,
  resolveInitialVideoStudioSelection,
  setSceneClip,
  shouldUseCompactVideoStudio,
  summarizeExportFlow,
} from "../video-studio-page-utils";

function makeNode(partial: Partial<VideoGraphNode> & Pick<VideoGraphNode, "id" | "nodeType">): VideoGraphNode {
  return {
    id: partial.id,
    nodeType: partial.nodeType,
    position: partial.position ?? { x: 0, y: 0 },
    config: partial.config ?? {},
    createdAt: partial.createdAt ?? "2026-01-01T00:00:00Z",
    updatedAt: partial.updatedAt ?? "2026-01-01T00:00:00Z",
  };
}

function makeAsset(partial: Partial<VideoAsset> & Pick<VideoAsset, "id" | "kind">): VideoAsset {
  return {
    id: partial.id,
    nodeId: partial.nodeId ?? null,
    kind: partial.kind,
    variantGroupId: partial.variantGroupId ?? null,
    storagePath: partial.storagePath ?? "k/x.mp4",
    mimeType: partial.mimeType ?? "video/mp4",
    sizeBytes: partial.sizeBytes ?? 1,
    width: partial.width ?? null,
    height: partial.height ?? null,
    durationSeconds: partial.durationSeconds ?? null,
    metadata: partial.metadata ?? {},
    createdAt: partial.createdAt ?? "2026-01-01T00:00:00Z",
  };
}

describe("evaluateExportGate", () => {
  it("blocks export when no clip_sequence node exists", () => {
    const result = evaluateExportGate([
      makeNode({ id: "a", nodeType: "text_input" }),
      makeNode({ id: "b", nodeType: "video_generation" }),
    ]);
    expect(result.canExport).toBe(false);
    expect(result.disabledReason).toMatch(/clip sequence/i);
  });

  it("blocks export when the clip_sequence node has no clipAssetIds", () => {
    const result = evaluateExportGate([makeNode({ id: "s", nodeType: "clip_sequence", config: {} })]);
    expect(result.canExport).toBe(false);
    expect(result.disabledReason).toMatch(/clip/i);
  });

  it("blocks export when clipAssetIds is empty", () => {
    const result = evaluateExportGate([makeNode({ id: "s", nodeType: "clip_sequence", config: { clipAssetIds: [] } })]);
    expect(result.canExport).toBe(false);
    expect(result.disabledReason).toMatch(/clip/i);
  });

  it("allows export when clipAssetIds contains a string", () => {
    const result = evaluateExportGate([
      makeNode({ id: "s", nodeType: "clip_sequence", config: { clipAssetIds: ["asset-1"] } }),
    ]);
    expect(result.canExport).toBe(true);
    expect(result.disabledReason).toBeNull();
  });

  it("ignores non-string clipAssetIds entries", () => {
    const result = evaluateExportGate([
      makeNode({
        id: "s",
        nodeType: "clip_sequence",
        config: { clipAssetIds: [42, null, undefined] },
      }),
    ]);
    expect(result.canExport).toBe(false);
  });
});

describe("derivePlayerClips", () => {
  it("returns the clip_sequence's clips in order, with labels resolved from assets", () => {
    const clips = derivePlayerClips(
      [makeNode({ id: "s", nodeType: "clip_sequence", config: { clipAssetIds: ["c2", "c1"] } })],
      [
        makeAsset({ id: "c1", kind: "generated_clip", metadata: { label: "Hook" } }),
        makeAsset({ id: "c2", kind: "generated_clip" }),
      ],
    );
    expect(clips).toEqual([{ id: "c2" }, { id: "c1", label: "Hook" }]);
  });

  it("excludes generated clips that are NOT in the sequence (orphaned retries)", () => {
    const clips = derivePlayerClips(
      [makeNode({ id: "s", nodeType: "clip_sequence", config: { clipAssetIds: ["c1"] } })],
      [
        makeAsset({ id: "c1", kind: "generated_clip" }),
        makeAsset({ id: "c2", kind: "generated_clip" }), // an earlier retry, never wired in
        makeAsset({ id: "c3", kind: "generated_clip" }),
      ],
    );
    expect(clips).toEqual([{ id: "c1" }]);
  });

  it("returns no clips when there is no clip_sequence node", () => {
    const clips = derivePlayerClips(
      [makeNode({ id: "v", nodeType: "video_generation" })],
      [makeAsset({ id: "c1", kind: "generated_clip" })],
    );
    expect(clips).toEqual([]);
  });

  it("surfaces a sequenced clip even when it is not yet in the asset list (just generated)", () => {
    const clips = derivePlayerClips(
      [makeNode({ id: "s", nodeType: "clip_sequence", config: { clipAssetIds: ["live-1"] } })],
      [],
    );
    expect(clips).toEqual([{ id: "live-1" }]);
  });

  it("de-dupes repeated ids and ignores non-string entries", () => {
    const clips = derivePlayerClips(
      [makeNode({ id: "s", nodeType: "clip_sequence", config: { clipAssetIds: ["c1", "c1", 42, null] } })],
      [],
    );
    expect(clips).toEqual([{ id: "c1" }]);
  });
});

describe("summarizeExportFlow", () => {
  it("asks for a sequence before export can happen", () => {
    const summary = summarizeExportFlow({
      nodes: [makeNode({ id: "v", nodeType: "video_generation" })],
      finalExportAssetId: null,
      exportStale: false,
    });

    expect(summary.state).toBe("needs_sequence");
    expect(summary.clipCount).toBe(0);
    expect(summary.label).toBe("Add sequence");
  });

  it("asks for generated clips when the sequence is empty", () => {
    const summary = summarizeExportFlow({
      nodes: [makeNode({ id: "s", nodeType: "clip_sequence", config: { clipAssetIds: [] } })],
      finalExportAssetId: null,
      exportStale: false,
    });

    expect(summary.state).toBe("needs_clips");
    expect(summary.clipCount).toBe(0);
    expect(summary.label).toBe("No clips in sequence");
  });

  it("summarizes a ready sequence before the first export", () => {
    const summary = summarizeExportFlow({
      nodes: [makeNode({ id: "s", nodeType: "clip_sequence", config: { clipAssetIds: ["c1", "c2", null] } })],
      finalExportAssetId: null,
      exportStale: false,
    });

    expect(summary.state).toBe("ready");
    expect(summary.clipCount).toBe(2);
    expect(summary.label).toBe("2 clips ready");
  });

  it("marks a final export as current when nothing changed", () => {
    const summary = summarizeExportFlow({
      nodes: [makeNode({ id: "s", nodeType: "clip_sequence", config: { clipAssetIds: ["c1"] } })],
      finalExportAssetId: "final-1",
      exportStale: false,
    });

    expect(summary.state).toBe("exported_current");
    expect(summary.label).toBe("Final MP4 current");
  });

  it("marks a final export as stale after sequence changes", () => {
    const summary = summarizeExportFlow({
      nodes: [makeNode({ id: "s", nodeType: "clip_sequence", config: { clipAssetIds: ["c1", "c2", "c3"] } })],
      finalExportAssetId: "final-1",
      exportStale: true,
    });

    expect(summary.state).toBe("exported_stale");
    expect(summary.clipCount).toBe(3);
    expect(summary.label).toBe("Re-export needed");
  });
});

describe("setSceneClip", () => {
  it("replaces the scene's existing clip in place (preserving order)", () => {
    const nodeByAsset = new Map([
      ["a1", "nodeA"],
      ["b1", "nodeB"],
    ]);
    expect(setSceneClip({ clipAssetIds: ["a1", "b1"], nodeByAsset, sceneNodeId: "nodeA", newAssetId: "a2" })).toEqual([
      "a2",
      "b1",
    ]);
  });

  it("appends when the scene is not in the sequence yet", () => {
    const nodeByAsset = new Map([["a1", "nodeA"]]);
    expect(setSceneClip({ clipAssetIds: ["a1"], nodeByAsset, sceneNodeId: "nodeB", newAssetId: "b1" })).toEqual([
      "a1",
      "b1",
    ]);
  });

  it("appends into an empty sequence", () => {
    expect(setSceneClip({ clipAssetIds: [], nodeByAsset: new Map(), sceneNodeId: "nodeA", newAssetId: "a1" })).toEqual([
      "a1",
    ]);
  });

  it("appends when the scene's current clip is unknown to the asset map (drift-safe)", () => {
    // `a1` is in the sequence but not resolvable to a node — we never produce an
    // old_asset_id the server would reject; we just add the chosen take.
    expect(
      setSceneClip({ clipAssetIds: ["a1"], nodeByAsset: new Map(), sceneNodeId: "nodeA", newAssetId: "a2" }),
    ).toEqual(["a1", "a2"]);
  });
});

describe("resolveInitialVideoStudioSelection", () => {
  const nodes = [
    makeNode({ id: "text-1", nodeType: "text_input" }),
    makeNode({ id: "sequence-1", nodeType: "clip_sequence" }),
    makeNode({ id: "video-1", nodeType: "video_generation" }),
  ];

  it("selects an explicit focus_node when it exists in the graph", () => {
    expect(resolveInitialVideoStudioSelection(nodes, new URLSearchParams("focus_node=video-1"))).toBe("video-1");
  });

  it("selects the task-side shot route param when it exists in the graph", () => {
    expect(resolveInitialVideoStudioSelection(nodes, new URLSearchParams("shot=video-1"))).toBe("video-1");
  });

  it("selects the first clip sequence for the chat handoff fallback", () => {
    expect(resolveInitialVideoStudioSelection(nodes, new URLSearchParams("select=clip_sequence"))).toBe("sequence-1");
  });

  it("ignores unknown focus nodes and unsupported selection requests", () => {
    expect(resolveInitialVideoStudioSelection(nodes, new URLSearchParams("focus_node=missing"))).toBeNull();
    expect(resolveInitialVideoStudioSelection(nodes, new URLSearchParams("select=video_generation"))).toBeNull();
  });
});

describe("shouldUseCompactVideoStudio", () => {
  it("uses the viewport mobile mode everywhere and measured container width only when embedded", () => {
    expect(shouldUseCompactVideoStudio({ isMobileViewport: true, embedded: false, containerWidth: 1200 })).toBe(true);
    expect(shouldUseCompactVideoStudio({ isMobileViewport: false, embedded: true, containerWidth: 719 })).toBe(true);
    expect(shouldUseCompactVideoStudio({ isMobileViewport: false, embedded: true, containerWidth: 720 })).toBe(false);
    expect(shouldUseCompactVideoStudio({ isMobileViewport: false, embedded: false, containerWidth: 500 })).toBe(false);
    expect(shouldUseCompactVideoStudio({ isMobileViewport: false, embedded: true, containerWidth: 0 })).toBe(false);
  });
});

describe("isVideoStudioShortcutInScope", () => {
  const visibleCanvas = {
    active: true,
    compact: false,
    embedded: true,
    embeddedSurface: "canvas" as const,
    targetInBoundary: true,
  };

  it("accepts shortcuts only inside the visible editable Studio canvas", () => {
    expect(isVideoStudioShortcutInScope(visibleCanvas)).toBe(true);
    expect(isVideoStudioShortcutInScope({ ...visibleCanvas, active: false })).toBe(false);
    expect(isVideoStudioShortcutInScope({ ...visibleCanvas, compact: true })).toBe(false);
    expect(isVideoStudioShortcutInScope({ ...visibleCanvas, embeddedSurface: "inspector" })).toBe(false);
    expect(isVideoStudioShortcutInScope({ ...visibleCanvas, targetInBoundary: false })).toBe(false);
  });
});
