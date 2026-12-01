import { describe, expect, test } from "bun:test";
import { buildGalleryCoverCompositionSource, parseGalleryCoverEntryPath } from "./composition.ts";

describe("gallery cover composition", () => {
  test("pins the real-artifact hero-settle and slow-scroll composition", () => {
    const source = buildGalleryCoverCompositionSource("pages/index.html");
    expect(source).toContain('id="GalleryCover"');
    expect(source).toContain("durationInFrames={144}");
    expect(source).toContain("fps={24}");
    expect(source).toContain('staticFile("capture.png")');
    expect(source).toContain("spring({frame");
    expect(source).toContain("[24, 143]");
    expect(source).toContain("[0, -1080]");
    expect(source).toContain("height: 1620");
    expect(source).not.toContain('height: "calc(100% + 54px)"');
    expect(source).not.toContain("email");
    expect(() => new Bun.Transpiler({ loader: "tsx" }).transformSync(source)).not.toThrow();
  });

  test("rejects caller-like absolute, traversal, backslash, and non-HTML entry paths", () => {
    expect(parseGalleryCoverEntryPath("index.html")).toBe("index.html");
    for (const path of ["../index.html", "/tmp/index.html", "pages\\index.html", "page.js", "a//index.html"]) {
      expect(() => parseGalleryCoverEntryPath(path)).toThrow("Invalid gallery cover entry path");
    }
  });

  test("preserves accepted literal percent, URL delimiter, space, and Unicode path names", () => {
    for (const path of [
      "pages/a%2Fb.html",
      "pages/literal%25.html",
      "pages/double%252F.html",
      "pages/query?.html",
      "pages/fragment#.html",
      "pages/space name.html",
      "pages/Україна.html",
    ]) {
      expect(parseGalleryCoverEntryPath(path)).toBe(path);
    }
  });
});
