import { describe, expect, it } from "bun:test";
import { ApiError } from "../client";
import { buildAddFigmaFileRequest, describeFigmaError, looksLikeFigmaUrl } from "../figma";

describe("looksLikeFigmaUrl", () => {
  it("accepts /file, /design, /proto, /board", () => {
    expect(looksLikeFigmaUrl("https://www.figma.com/file/abc123XYZ45/Slug")).toBe(true);
    expect(looksLikeFigmaUrl("https://www.figma.com/design/abc123XYZ45/Slug?node-id=1-2")).toBe(true);
    expect(looksLikeFigmaUrl("https://figma.com/proto/abc123XYZ45/")).toBe(true);
    expect(looksLikeFigmaUrl("https://www.figma.com/board/abc123XYZ45/Brainstorm")).toBe(true);
  });

  it("rejects non-figma URLs", () => {
    expect(looksLikeFigmaUrl("https://figma.evil.com/file/abc123XYZ45/X")).toBe(false);
    expect(looksLikeFigmaUrl("https://example.com/figma")).toBe(false);
    expect(looksLikeFigmaUrl("ftp://www.figma.com/file/abc123XYZ45/X")).toBe(false);
  });

  it("rejects too-short file keys", () => {
    expect(looksLikeFigmaUrl("https://www.figma.com/file/abc/X")).toBe(false);
  });

  it("tolerates trim-able whitespace", () => {
    expect(looksLikeFigmaUrl("  https://www.figma.com/file/abc123XYZ45/X  ")).toBe(true);
  });
});

describe("buildAddFigmaFileRequest", () => {
  it("targets /projects/:id/figma-files with snake_case body", () => {
    expect(
      buildAddFigmaFileRequest({
        projectId: "11111111-2222-3333-4444-555555555555",
        url: "https://www.figma.com/file/abc123XYZ45/X",
      }),
    ).toEqual({
      path: "/projects/11111111-2222-3333-4444-555555555555/figma-files",
      body: {
        url: "https://www.figma.com/file/abc123XYZ45/X",
        parent_folder_id: null,
      },
    });
  });

  it("passes parent_folder_id through (snake_case key on the wire)", () => {
    const req = buildAddFigmaFileRequest({
      projectId: "11111111-2222-3333-4444-555555555555",
      url: "https://www.figma.com/file/abc123XYZ45/X",
      parentFolderId: "aaaa1111-bbbb-cccc-dddd-eeee22223333",
    });
    expect(req.body.parent_folder_id).toBe("aaaa1111-bbbb-cccc-dddd-eeee22223333");
    // Boundary leak guard — must not send camelCase
    expect("parentFolderId" in req.body).toBe(false);
  });
});

describe("describeFigmaError", () => {
  it("translates known error codes", () => {
    const err = new ApiError({
      status: 502,
      body: { error: "figma_token_invalid", message: "401 from figma" },
    });
    expect(describeFigmaError(err)).toContain("can't access this file");
  });

  it("falls back to body.message for unknown errors", () => {
    const err = new ApiError({ status: 500, body: { error: "some_new_code", message: "server fell over" } });
    expect(describeFigmaError(err)).toBe("server fell over");
  });

  it("handles plain Error", () => {
    expect(describeFigmaError(new Error("boom"))).toBe("boom");
  });
});
