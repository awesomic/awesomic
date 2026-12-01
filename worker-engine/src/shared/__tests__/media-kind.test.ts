import { describe, expect, test } from "bun:test";
import { isMediaFilePath, mimeTypeForPath } from "../media-kind.ts";

describe("isMediaFilePath", () => {
  test("counts every media kind a page loads, including formats no list named", () => {
    for (const path of ["a/duck.glb", "scene.gltf", "tex.ktx2", "hero.PNG", "song.mp3", "clip.webm", "f.woff2"]) {
      expect(isMediaFilePath(path)).toBe(true);
    }
  });

  test("leaves data, source, notes and scripts out", () => {
    for (const path of ["config.json", "notes.md", "main.ts", "app.js", ".env", "page.html", "README"]) {
      expect(isMediaFilePath(path)).toBe(false);
    }
  });
});

describe("mimeTypeForPath", () => {
  test("types an upper-case extension like its lower-case form", () => {
    expect(mimeTypeForPath("models/Duck.GLB")).toBe("model/gltf-binary");
    expect(mimeTypeForPath("Hero.PNG")).toBe("image/png");
    expect(mimeTypeForPath("STYLE.CSS")).toBe("text/css");
  });

  test("drops parameters and falls back to octet-stream for an unknown or missing extension", () => {
    expect(mimeTypeForPath("page.html")).toBe("text/html");
    expect(mimeTypeForPath("README")).toBe("application/octet-stream");
    expect(mimeTypeForPath(".env")).toBe("application/octet-stream");
  });
});
