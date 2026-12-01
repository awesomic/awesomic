import { describe, expect, test } from "bun:test";
import type { ProjectFile } from "@/api/files";
import {
  buildFigmaFrameTileId,
  expandFigmaFrames,
  isVirtualFigmaFrame,
  readFigmaFrameVirtualMeta,
  safeFigmaNodeId,
} from "../figma-virtual-files";

function file(overrides: Partial<ProjectFile>): ProjectFile {
  return {
    id: "file-1",
    projectId: "project-1",
    parentFolderId: null,
    kind: "file",
    name: "untitled",
    mimeType: null,
    sizeBytes: null,
    storagePath: null,
    externalUrl: null,
    purpose: null,
    labels: [],
    metadata: {},
    uploadStatus: "active",
    currentVersionId: null,
    sourceRunId: null,
    uploadedBy: null,
    uploadedByName: null,
    uploadedByEmail: null,
    createdAt: "2026-05-17T00:00:00.000Z",
    updatedAt: "2026-05-17T00:00:00.000Z",
    deletedAt: null,
    ...overrides,
  };
}

const FIGMA_FRAMES_META = {
  source: "figma",
  fileKey: "abc123",
  frames: [
    { id: "1:2", name: "Logo", path: "UI / Logo" },
    { id: "17:3", name: "App Home", path: "UI / App Home", thumbnailUrl: "https://figma.example/h.png" },
  ],
};

describe("safeFigmaNodeId", () => {
  test("replaces colons with hyphens", () => {
    expect(safeFigmaNodeId("17:3")).toBe("17-3");
    expect(safeFigmaNodeId("1:2:3")).toBe("1-2-3");
  });
  test("passes through already-safe ids", () => {
    expect(safeFigmaNodeId("1-2")).toBe("1-2");
  });
});

describe("buildFigmaFrameTileId", () => {
  test("joins parent and safe node id with double underscore", () => {
    expect(buildFigmaFrameTileId("file-1", "17:3")).toBe("file-1__17-3");
  });
});

describe("expandFigmaFrames", () => {
  test("emits one tile per frame, dropping the parent figma row", () => {
    const figmaFile = file({
      id: "file-1",
      kind: "link",
      name: "figma integration test",
      metadata: FIGMA_FRAMES_META,
    });
    const other = file({ id: "file-2", kind: "file", name: "logo.png" });

    const expanded = expandFigmaFrames([figmaFile, other]);

    expect(expanded.map((f) => f.id)).toEqual(["file-1__1-2", "file-1__17-3", "file-2"]);
    expect(expanded[0]?.name).toBe("Logo");
    expect(expanded[1]?.name).toBe("App Home");
    const meta = readFigmaFrameVirtualMeta(expanded[1]!);
    expect(meta).toEqual({
      source: "figma_frame",
      parentFileId: "file-1",
      fileKey: "abc123",
      nodeId: "17:3",
      nodeIdSafe: "17-3",
      thumbnailUrl: "https://figma.example/h.png",
      frameName: "App Home",
      framePath: "UI / App Home",
    });
  });

  test("passes non-figma files through unchanged", () => {
    const generic = file({ id: "file-2", kind: "file", name: "x.png" });
    const expanded = expandFigmaFrames([generic]);
    expect(expanded).toEqual([generic]);
  });

  test("keeps the parent row when frames are empty (oembed-attached fallback)", () => {
    const oembed = file({
      id: "file-3",
      kind: "link",
      name: "oembed-only",
      metadata: { source: "figma", fileKey: "k", frames: [] },
    });
    const expanded = expandFigmaFrames([oembed]);
    expect(expanded).toHaveLength(1);
    expect(expanded[0]?.id).toBe("file-3");
    expect(isVirtualFigmaFrame(expanded[0]!)).toBe(false);
  });

  test("skips malformed frame entries without crashing", () => {
    const figmaFile = file({
      id: "file-1",
      kind: "link",
      metadata: {
        source: "figma",
        fileKey: "k",
        frames: [{ id: "1:2", name: "Good" }, { name: "missing id" }, null, { id: 999, name: "wrong type" }],
      },
    });
    const expanded = expandFigmaFrames([figmaFile]);
    expect(expanded.map((f) => f.name)).toEqual(["Good"]);
  });
});
