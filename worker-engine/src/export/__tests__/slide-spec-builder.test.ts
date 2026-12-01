/**
 * Tests for the slide-spec builder's pure helpers.
 *
 * The DOM walker itself (`buildSlideSpec`) requires a real Playwright browser
 * + filesystem, so it's covered by the renderer integration test instead.
 * These specs lock the input-normalization layer that runs after the page
 * eval — drift here re-introduces the "all text in CSS rgb format" problem.
 */

import { describe, expect, it } from "bun:test";
import { artifactRelPathFromUrl, parseRgba, parseWeight, rgbToHex } from "../slide-spec-builder.ts";

describe("rgbToHex", () => {
  it("converts rgb() to #rrggbb", () => {
    expect(rgbToHex("rgb(255, 0, 0)")).toBe("#ff0000");
    expect(rgbToHex("rgb(0, 255, 0)")).toBe("#00ff00");
    expect(rgbToHex("rgb(0, 0, 255)")).toBe("#0000ff");
    expect(rgbToHex("rgb(26, 26, 26)")).toBe("#1a1a1a");
  });

  it("converts rgba() (drops alpha)", () => {
    expect(rgbToHex("rgba(255, 255, 255, 0.5)")).toBe("#ffffff");
    expect(rgbToHex("rgba(0, 0, 0, 1)")).toBe("#000000");
  });

  it("tolerates extra whitespace", () => {
    expect(rgbToHex("rgb( 12 ,  34 ,  56 )")).toBe("#0c2238");
  });

  it("returns null for unparseable input", () => {
    expect(rgbToHex(undefined)).toBeNull();
    expect(rgbToHex("")).toBeNull();
    expect(rgbToHex("oklab(0.5 0.1 0.1)")).toBeNull();
    expect(rgbToHex("#abcdef")).toBeNull(); // hex in already — caller would pass directly
  });

  it("returns null when components are out of [0,255]", () => {
    expect(rgbToHex("rgb(300, 0, 0)")).toBeNull();
  });
});

describe("parseWeight", () => {
  it("returns numeric weight from numeric string", () => {
    expect(parseWeight("100")).toBe(100);
    expect(parseWeight("400")).toBe(400);
    expect(parseWeight("700")).toBe(700);
    expect(parseWeight("900")).toBe(900);
  });

  it("maps named weights", () => {
    expect(parseWeight("bold")).toBe(700);
    expect(parseWeight("bolder")).toBe(700);
    expect(parseWeight("normal")).toBe(400);
    expect(parseWeight("lighter")).toBe(400);
  });

  it("falls back to 400 for missing / unparseable input", () => {
    expect(parseWeight(undefined)).toBe(400);
    expect(parseWeight("")).toBe(400);
    expect(parseWeight("hello")).toBe(400);
  });

  it("is case-insensitive on named weights", () => {
    expect(parseWeight("BOLD")).toBe(700);
    expect(parseWeight("Normal")).toBe(400);
  });
});

describe("parseRgba", () => {
  it("parses rgb() with implicit alpha = 1", () => {
    expect(parseRgba("rgb(10, 20, 30)")).toEqual({ r: 10, g: 20, b: 30, a: 1 });
  });

  it("parses rgba() with explicit alpha", () => {
    expect(parseRgba("rgba(255, 255, 255, 0.5)")).toEqual({ r: 255, g: 255, b: 255, a: 0.5 });
    expect(parseRgba("rgba(0, 0, 0, 1)")).toEqual({ r: 0, g: 0, b: 0, a: 1 });
  });

  it("treats fully transparent as null (no fill)", () => {
    expect(parseRgba("rgba(0, 0, 0, 0)")).toBeNull();
    expect(parseRgba("rgba(255, 255, 255, 0)")).toBeNull();
  });

  it("returns null for unparseable input", () => {
    expect(parseRgba(undefined)).toBeNull();
    expect(parseRgba("")).toBeNull();
    expect(parseRgba("oklab(0.5 0.1 0.1)")).toBeNull();
    expect(parseRgba("rgba(300, 0, 0, 0.5)")).toBeNull();
    expect(parseRgba("rgba(0, 0, 0, 1.5)")).toBeNull();
  });

  it("rounds fractional rgb components", () => {
    // CSS allows percent-style decimals; we round to integer 0..255.
    expect(parseRgba("rgba(10.4, 20.6, 30.5, 1)")).toEqual({ r: 10, g: 21, b: 31, a: 1 });
  });
});

describe("artifactRelPathFromUrl", () => {
  const prefix = "http://127.0.0.1:4500/artifacts/run-a/";

  it("maps a same-run URL to a run-relative path, dropping query and hash", () => {
    expect(artifactRelPathFromUrl(`${prefix}phase01/images/a%20b.png?v=1#x`, prefix)).toBe("phase01/images/a b.png");
  });

  it("refuses another run, another origin and non-http URLs", () => {
    expect(artifactRelPathFromUrl("http://127.0.0.1:4500/artifacts/run-b/x.png", prefix)).toBeNull();
    expect(artifactRelPathFromUrl("http://127.0.0.1:4500/artifacts/run-ab/x.png", prefix)).toBeNull();
    expect(artifactRelPathFromUrl("http://169.254.169.254/artifacts/run-a/x.png", prefix)).toBeNull();
    expect(artifactRelPathFromUrl("http://127.0.0.1:4500/other/x.png", prefix)).toBeNull();
    expect(
      artifactRelPathFromUrl(
        "http://127.0.0.1:4500/artifacts/imports/123e4567-e89b-12d3-a456-426614174000/x.png",
        prefix,
      ),
    ).toBeNull();
    expect(artifactRelPathFromUrl("file:///etc/passwd", prefix)).toBeNull();
  });

  it("decodes traversal once so the confined reader can refuse it", () => {
    expect(artifactRelPathFromUrl(`${prefix}%2e%2e%2frun-b/x.png`, prefix)).toBe("../run-b/x.png");
  });

  it("keeps a double-encoded name literal and skips malformed escapes", () => {
    expect(artifactRelPathFromUrl(`${prefix}%252e%252e/x.png`, prefix)).toBe("%2e%2e/x.png");
    expect(artifactRelPathFromUrl(`${prefix}%E0%A4%A.png`, prefix)).toBeNull();
  });
});
