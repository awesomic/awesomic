import { describe, expect, it } from "bun:test";
import { pickPreviewMold } from "../pick-preview-mold";

describe("pickPreviewMold", () => {
  it("routes links to Reference", () => {
    expect(pickPreviewMold({ kind: "link", mimeType: null })).toBe("reference");
  });

  it("routes DESIGN.md to Document", () => {
    expect(pickPreviewMold({ kind: "design_md", mimeType: "text/markdown" })).toBe("document");
  });

  it("routes video to Raster (poster frame)", () => {
    expect(pickPreviewMold({ kind: "video", mimeType: "video/mp4" })).toBe("raster");
  });

  it("routes generated_artifact (no producer in this PR) to Document via MIME fallback", () => {
    // Sprint 3 will add the producer + a dedicated case; today the kind is
    // reserved by the schema but no row exists, and the MIME path safely
    // routes text/html to Document. (Codex /review round-5 — 2026-04-22)
    expect(pickPreviewMold({ kind: "generated_artifact", mimeType: "text/html" })).toBe("document");
  });

  it("routes image/* MIMEs to Raster", () => {
    expect(pickPreviewMold({ kind: "file", mimeType: "image/png" })).toBe("raster");
    expect(pickPreviewMold({ kind: "file", mimeType: "image/jpeg" })).toBe("raster");
    expect(pickPreviewMold({ kind: "file", mimeType: "image/webp" })).toBe("raster");
    expect(pickPreviewMold({ kind: "file", mimeType: "IMAGE/GIF" })).toBe("raster");
  });

  it("routes PDF + doc MIMEs to Document", () => {
    expect(pickPreviewMold({ kind: "file", mimeType: "application/pdf" })).toBe("document");
    expect(pickPreviewMold({ kind: "file", mimeType: "application/msword" })).toBe("document");
    expect(
      pickPreviewMold({
        kind: "file",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }),
    ).toBe("document");
  });

  it("falls back to Document for unknown MIMEs", () => {
    expect(pickPreviewMold({ kind: "file", mimeType: "application/octet-stream" })).toBe("document");
    expect(pickPreviewMold({ kind: "file", mimeType: null })).toBe("document");
    expect(pickPreviewMold({ kind: "file", mimeType: "" })).toBe("document");
  });
});
