import { describe, expect, test } from "bun:test";
import { normalizeFigmaNodeId, resolveExportNodeIds, resolveFigmaTarget } from "../mcp-figma-target.ts";

const FILE_ID = "11111111-2222-4333-8444-555555555555";
const DESIGN_URL = "https://www.figma.com/design/key12345678/My-File?node-id=12-34&t=abc";

describe("resolveFigmaTarget", () => {
  test("file_id wins when both file_id and url are provided", () => {
    expect(resolveFigmaTarget({ file_id: FILE_ID, url: DESIGN_URL })).toEqual({
      kind: "file_id",
      fileId: FILE_ID,
    });
  });

  test("url-only target parses file key, normalizes node-id, and returns the canonical url", () => {
    expect(resolveFigmaTarget({ url: DESIGN_URL })).toEqual({
      kind: "url",
      fileKey: "key12345678",
      nodeId: "12:34",
      sourceUrl: "https://www.figma.com/design/key12345678",
    });
  });

  test("accepts file, proto, and board url kinds", () => {
    for (const kind of ["file", "proto", "board"]) {
      const target = resolveFigmaTarget({ url: `https://figma.com/${kind}/key12345678/slug` });
      expect(target).toMatchObject({ kind: "url", fileKey: "key12345678", nodeId: null });
    }
  });

  test("missing both inputs returns figma_target_missing", () => {
    expect(resolveFigmaTarget({})).toMatchObject({ kind: "error", error: "figma_target_missing" });
    expect(resolveFigmaTarget({ url: "   " })).toMatchObject({ kind: "error", error: "figma_target_missing" });
  });

  test("non-figma or malformed urls return figma_url_invalid", () => {
    for (const url of ["https://example.com/design/abc123def456", "https://www.figma.com/files/recent", "not a url"]) {
      expect(resolveFigmaTarget({ url })).toMatchObject({ kind: "error", error: "figma_url_invalid" });
    }
  });
});

describe("normalizeFigmaNodeId", () => {
  test("converts url dash form to the api colon form", () => {
    expect(normalizeFigmaNodeId("12-34")).toBe("12:34");
  });

  test("keeps colon form and null untouched", () => {
    expect(normalizeFigmaNodeId("12:34")).toBe("12:34");
    expect(normalizeFigmaNodeId(null)).toBeNull();
  });
});

describe("resolveExportNodeIds", () => {
  test("explicit node_ids win over the target default", () => {
    expect(resolveExportNodeIds(["1:2", "3:4"], "12-34")).toEqual(["1:2", "3:4"]);
  });

  test("explicit node_ids in url dash form are normalized too", () => {
    expect(resolveExportNodeIds(["12-34"], null)).toEqual(["12:34"]);
  });

  test("falls back to the target's node-id, normalized", () => {
    expect(resolveExportNodeIds(undefined, "12-34")).toEqual(["12:34"]);
    expect(resolveExportNodeIds([], "12:34")).toEqual(["12:34"]);
  });

  test("returns null when nothing identifies a node", () => {
    expect(resolveExportNodeIds(undefined, null)).toBeNull();
  });
});
