import { describe, expect, test } from "bun:test";
import { GALLERY_FILE_KINDS, galleryFileKind } from "./gallery-file-kind.ts";

describe("galleryFileKind", () => {
  test("the stored mime type decides first", () => {
    expect(galleryFileKind("index.html", "text/html; charset=utf-8")).toBe("html");
    expect(galleryFileKind("css/main.css", "text/css")).toBe("style");
    expect(galleryFileKind("app.js", "text/javascript")).toBe("script");
    expect(galleryFileKind("data.json", "application/json")).toBe("data");
    expect(galleryFileKind("hero.png", "image/png")).toBe("image");
    expect(galleryFileKind("Inter.woff2", "font/woff2")).toBe("font");
    expect(galleryFileKind("loop.mp4", "video/mp4")).toBe("video");
    expect(galleryFileKind("click.mp3", "audio/mpeg")).toBe("audio");
    // A misleading extension does not override a real mime type.
    expect(galleryFileKind("photo.css", "image/jpeg")).toBe("image");
  });

  test("the extension decides when the mime type is generic or missing", () => {
    expect(galleryFileKind("fonts/Inter.WOFF2", "application/octet-stream")).toBe("font");
    expect(galleryFileKind("module.mjs", null)).toBe("script");
    expect(galleryFileKind("scene.glb", "")).toBe("data");
    expect(galleryFileKind("page.htm", undefined)).toBe("html");
  });

  test("anything unknown is other, never a failure", () => {
    expect(galleryFileKind("README", "application/octet-stream")).toBe("other");
    expect(galleryFileKind("archive.zip", "application/zip")).toBe("other");
  });

  test("every result is a listed kind", () => {
    for (const [path, mime] of [
      ["a.html", "text/html"],
      ["b.bin", null],
      ["c.svg", "image/svg+xml"],
    ] as const) {
      expect(GALLERY_FILE_KINDS).toContain(galleryFileKind(path, mime));
    }
  });
});
