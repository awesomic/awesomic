import { describe, expect, test } from "bun:test";
import {
  computeSlideDimensions,
  resolveSlideArtboard,
  SLIDE_ARTBOARD_9_16,
  SLIDE_ARTBOARD_16_9,
} from "../presentation-canvas-helpers";

describe("slide artboard canonical sizes", () => {
  test("16:9 matches the backend render-fit viewport (1280×720)", () => {
    expect(SLIDE_ARTBOARD_16_9).toEqual({ width: 1280, height: 720 });
    expect(SLIDE_ARTBOARD_16_9.width / SLIDE_ARTBOARD_16_9.height).toBeCloseTo(16 / 9, 6);
  });

  test("9:16 is the portrait transpose (720×1280)", () => {
    expect(SLIDE_ARTBOARD_9_16).toEqual({ width: 720, height: 1280 });
    expect(SLIDE_ARTBOARD_9_16.width / SLIDE_ARTBOARD_9_16.height).toBeCloseTo(9 / 16, 6);
  });

  test("computeSlideDimensions returns the canonical constants", () => {
    expect(computeSlideDimensions("16:9")).toEqual({ width: 1280, height: 720 });
    expect(computeSlideDimensions("9:16")).toEqual({ width: 720, height: 1280 });
  });

  test("resolveSlideArtboard defaults an unknown aspect to 16:9", () => {
    expect(resolveSlideArtboard(undefined)).toEqual({ width: 1280, height: 720 });
    expect(resolveSlideArtboard(null)).toEqual({ width: 1280, height: 720 });
    expect(resolveSlideArtboard("16:9")).toEqual({ width: 1280, height: 720 });
    expect(resolveSlideArtboard("9:16")).toEqual({ width: 720, height: 1280 });
  });
});
