import { describe, expect, test } from "bun:test";
import {
  clipAssetIdsFromConfig,
  normalizeClipSequenceConfig,
  placeSceneClipInSequence,
  reconstructClipAssetIds,
  videoNodeOrderBySql,
} from "../lib/video-clip-sequence.ts";

const SEQ = "seq-1";

test("video node SQL order is position-based with stable tie-breakers", () => {
  expect(videoNodeOrderBySql("source")).toBe(
    "CASE WHEN jsonb_typeof(source.position->'x') = 'number' THEN (source.position->>'x')::numeric ELSE 0 END ASC, " +
      "CASE WHEN jsonb_typeof(source.position->'y') = 'number' THEN (source.position->>'y')::numeric ELSE 0 END ASC, " +
      "source.created_at ASC, source.id ASC",
  );
  expect(() => videoNodeOrderBySql("source; DROP TABLE video_assets")).toThrow("SQL alias");
});

describe("reconstructClipAssetIds", () => {
  test("includes clips from video nodes wired into the clip handle in explicit graph order", () => {
    const ids = reconstructClipAssetIds({
      clipSequenceNodeId: SEQ,
      edges: [
        { sourceNodeId: "vid-a", targetNodeId: SEQ, targetHandle: "clip" },
        { sourceNodeId: "vid-b", targetNodeId: SEQ, targetHandle: "clip" },
      ],
      videoNodeIds: new Set(["vid-a", "vid-b"]),
      videoNodeOrder: ["vid-a", "vid-b"],
      generatedClips: [
        // Completion order is deliberately the reverse of graph/shot order.
        { id: "clip-b", nodeId: "vid-b", createdAt: "2026-05-22T07:12:00.000Z" },
        { id: "clip-a", nodeId: "vid-a", createdAt: "2026-05-22T07:34:00.000Z" },
      ],
    });
    expect(ids).toEqual(["clip-a", "clip-b"]);
  });

  test("keeps only the LATEST clip per node — a revision/re-run replaces the prior take", () => {
    const ids = reconstructClipAssetIds({
      clipSequenceNodeId: SEQ,
      edges: [{ sourceNodeId: "vid-a", targetNodeId: SEQ, targetHandle: "clip" }],
      videoNodeIds: new Set(["vid-a"]),
      generatedClips: [
        { id: "clip-old", nodeId: "vid-a", createdAt: "2026-05-22T07:12:00.000Z" },
        { id: "clip-new", nodeId: "vid-a", createdAt: "2026-05-22T07:34:00.000Z" },
      ],
    });
    expect(ids).toEqual(["clip-new"]);
  });

  test("a revised scene stays in place and does NOT add a duplicate (the export-merges-old bug)", () => {
    const ids = reconstructClipAssetIds({
      clipSequenceNodeId: SEQ,
      edges: [
        { sourceNodeId: "vid-1", targetNodeId: SEQ, targetHandle: "clip" },
        { sourceNodeId: "vid-2", targetNodeId: SEQ, targetHandle: "clip" },
      ],
      videoNodeIds: new Set(["vid-1", "vid-2"]),
      generatedClips: [
        { id: "clip-1", nodeId: "vid-1", createdAt: "2026-05-22T07:00:00.000Z" },
        { id: "clip-2-old", nodeId: "vid-2", createdAt: "2026-05-22T07:10:00.000Z" },
        { id: "clip-2-new", nodeId: "vid-2", createdAt: "2026-05-22T07:30:00.000Z" },
      ],
    });
    expect(ids).toEqual(["clip-1", "clip-2-new"]);
  });

  test("excludes clips whose node is not wired into the clip handle of THIS sequence", () => {
    const ids = reconstructClipAssetIds({
      clipSequenceNodeId: SEQ,
      edges: [
        { sourceNodeId: "vid-a", targetNodeId: SEQ, targetHandle: "clip" },
        { sourceNodeId: "vid-b", targetNodeId: "other-seq", targetHandle: "clip" },
        { sourceNodeId: "txt", targetNodeId: SEQ, targetHandle: "prompt" },
      ],
      videoNodeIds: new Set(["vid-a", "vid-b"]),
      generatedClips: [
        { id: "clip-a", nodeId: "vid-a", createdAt: "2026-05-22T07:12:00.000Z" },
        { id: "clip-b", nodeId: "vid-b", createdAt: "2026-05-22T07:34:00.000Z" },
      ],
    });
    expect(ids).toEqual(["clip-a"]);
  });

  test("returns empty when no wired generated clips exist", () => {
    const ids = reconstructClipAssetIds({
      clipSequenceNodeId: SEQ,
      edges: [{ sourceNodeId: "vid-a", targetNodeId: SEQ, targetHandle: "clip" }],
      videoNodeIds: new Set(["vid-a"]),
      generatedClips: [],
    });
    expect(ids).toEqual([]);
  });

  test("ignores assets with a null nodeId", () => {
    const ids = reconstructClipAssetIds({
      clipSequenceNodeId: SEQ,
      edges: [{ sourceNodeId: "vid-a", targetNodeId: SEQ, targetHandle: "clip" }],
      videoNodeIds: new Set(["vid-a"]),
      generatedClips: [{ id: "final-export", nodeId: null, createdAt: "2026-05-22T07:40:00.000Z" }],
    });
    expect(ids).toEqual([]);
  });
});

describe("clip sequence config normalization", () => {
  test("accepts snake_case clip ids from the UI graph payload and stores canonical camelCase", () => {
    expect(normalizeClipSequenceConfig({ clip_asset_ids: ["clip-a", "clip-b"], label: "draft" })).toEqual({
      clipAssetIds: ["clip-a", "clip-b"],
      label: "draft",
    });
  });

  test("drops stale snake_case shadow ids when canonical clipAssetIds already exists", () => {
    const normalized = normalizeClipSequenceConfig({
      clipAssetIds: ["clip-new-a", "clip-new-b"],
      clip_asset_ids: ["clip-stale"],
    });
    expect(normalized).toEqual({ clipAssetIds: ["clip-new-a", "clip-new-b"] });
    expect(clipAssetIdsFromConfig(normalized)).toEqual(["clip-new-a", "clip-new-b"]);
  });

  test("preserves a clipsCurated marker through normalization", () => {
    expect(normalizeClipSequenceConfig({ clipAssetIds: ["a"], clipsCurated: true })).toEqual({
      clipAssetIds: ["a"],
      clipsCurated: true,
    });
  });
});

describe("placeSceneClipInSequence — scene-keyed replace-or-insert", () => {
  test("appends when the scene has no entry yet", () => {
    expect(
      placeSceneClipInSequence({ clipAssetIds: ["x"], sceneAssetIds: new Set(["a1", "a2"]), newAssetId: "a1" }),
    ).toEqual(["x", "a1"]);
  });

  test("inserts a newly completed scene by graph order instead of completion order", () => {
    expect(
      placeSceneClipInSequence({
        clipAssetIds: ["clip-b"],
        sceneAssetIds: new Set(["clip-a"]),
        newAssetId: "clip-a",
        sceneNodeId: "vid-a",
        videoNodeOrder: ["vid-a", "vid-b"],
        assetNodeIdByAssetId: new Map([["clip-b", "vid-b"]]),
      }),
    ).toEqual(["clip-a", "clip-b"]);
  });

  test("replaces the scene's existing take in place (no duplicate on re-run)", () => {
    // Scene produced take a1 (in the sequence), re-run mints a2 → a2 replaces a1.
    expect(
      placeSceneClipInSequence({
        clipAssetIds: ["a1", "x"],
        sceneAssetIds: new Set(["a1", "a2"]),
        newAssetId: "a2",
      }),
    ).toEqual(["a2", "x"]);
  });

  test("collapses pre-existing duplicate entries of the same scene into one", () => {
    expect(
      placeSceneClipInSequence({
        clipAssetIds: ["a1", "x", "a2"],
        sceneAssetIds: new Set(["a1", "a2", "a3"]),
        newAssetId: "a3",
      }),
    ).toEqual(["a3", "x"]);
  });

  test("is a no-op when the new asset is already present (SSE/connect replay)", () => {
    expect(
      placeSceneClipInSequence({ clipAssetIds: ["a1", "x"], sceneAssetIds: new Set(["a1", "a2"]), newAssetId: "a1" }),
    ).toEqual(["a1", "x"]);
  });

  test("collapses a pre-existing same-scene duplicate even when the new id is already in the list", () => {
    // A UI writer may post [B1, B2] (both from one scene); the next server touch
    // must repair it to [B2] rather than freeze it — so no early-return on present.
    expect(
      placeSceneClipInSequence({
        clipAssetIds: ["B1", "x", "B2"],
        sceneAssetIds: new Set(["B1", "B2"]),
        newAssetId: "B2",
      }),
    ).toEqual(["B2", "x"]);
  });
});
