import { describe, expect, it } from "bun:test";
import { isSvgAttachment } from "../use-svg-data-url";

describe("isSvgAttachment", () => {
  it("detects SVG by MIME type (case + params tolerant)", () => {
    expect(isSvgAttachment("image/svg+xml", "x")).toBe(true);
    expect(isSvgAttachment("IMAGE/SVG+XML; charset=utf-8", "x")).toBe(true);
  });

  it("detects SVG by .svg filename when the MIME is missing", () => {
    expect(isSvgAttachment(null, "logo.svg")).toBe(true);
    expect(isSvgAttachment(undefined, "LOGO.SVG")).toBe(true);
  });

  it("returns false for raster images and other files", () => {
    expect(isSvgAttachment("image/png", "photo.png")).toBe(false);
    expect(isSvgAttachment(null, "notes.txt")).toBe(false);
    expect(isSvgAttachment(null, null)).toBe(false);
  });
});
