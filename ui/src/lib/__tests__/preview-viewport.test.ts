import { describe, expect, test } from "bun:test";
import {
  computePreviewScale,
  PREVIEW_DESKTOP_REFERENCE_WIDTH,
  PREVIEW_RENDER_WIDTHS,
  resolvePreviewRenderWidth,
} from "../preview-viewport";

describe("computePreviewScale", () => {
  test("scales down when the panel is narrower than the render width", () => {
    expect(computePreviewScale(640, 1280)).toBe(0.5);
    expect(computePreviewScale(384, 768)).toBe(0.5);
  });

  test("never upscales past 1 when the panel is wider", () => {
    expect(computePreviewScale(1000, 768)).toBe(1);
    expect(computePreviewScale(1920, 1280)).toBe(1);
    expect(computePreviewScale(800, 375)).toBe(1);
  });

  test("returns 1 for non-positive or non-finite inputs (pre-measurement)", () => {
    expect(computePreviewScale(0, 1280)).toBe(1);
    expect(computePreviewScale(-10, 1280)).toBe(1);
    expect(computePreviewScale(640, 0)).toBe(1);
    expect(computePreviewScale(Number.NaN, 1280)).toBe(1);
    expect(computePreviewScale(640, Number.POSITIVE_INFINITY)).toBe(1);
  });

  test("exposes the tablet/mobile device render widths", () => {
    expect(PREVIEW_RENDER_WIDTHS).toEqual({ tablet: 768, mobile: 375 });
  });
});

describe("resolvePreviewRenderWidth", () => {
  test("tablet/mobile use their fixed device width regardless of window", () => {
    expect(resolvePreviewRenderWidth("tablet", 2000)).toBe(768);
    expect(resolvePreviewRenderWidth("tablet", 300)).toBe(768);
    expect(resolvePreviewRenderWidth("mobile", 2000)).toBe(375);
  });

  test("desktop renders at the window width when it is at least the minimum", () => {
    expect(resolvePreviewRenderWidth("desktop", 1920)).toBe(1920);
    expect(resolvePreviewRenderWidth("desktop", 1366)).toBe(1366);
  });

  test("desktop clamps to the minimum desktop width on a small window", () => {
    expect(resolvePreviewRenderWidth("desktop", 1000)).toBe(PREVIEW_DESKTOP_REFERENCE_WIDTH);
    expect(resolvePreviewRenderWidth("desktop", 0)).toBe(PREVIEW_DESKTOP_REFERENCE_WIDTH);
  });

  test("split + fullscreen share the desktop render width (same window) → split is fullscreen scaled", () => {
    const windowWidth = 1366;
    const renderWidth = resolvePreviewRenderWidth("desktop", windowWidth);
    // Fullscreen panel == window → scale 1 (full width); split panel < window → scaled down.
    expect(computePreviewScale(windowWidth, renderWidth)).toBe(1);
    const splitScale = computePreviewScale(609, renderWidth);
    expect(splitScale).toBeCloseTo(609 / 1366, 5);
    expect(splitScale).toBeLessThan(1);
  });
});
