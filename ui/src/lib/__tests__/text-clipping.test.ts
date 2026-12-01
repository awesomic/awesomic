import { describe, expect, it } from "bun:test";
import { isHorizontallyClipped } from "../text-clipping";

describe("isHorizontallyClipped", () => {
  it("reports text that overflows its box", () => {
    expect(isHorizontallyClipped(320, 180)).toBe(true);
  });

  it("does not report text that fits exactly", () => {
    expect(isHorizontallyClipped(180, 180)).toBe(false);
  });

  it("absorbs the sub-pixel rounding that inflates scrollWidth by a pixel", () => {
    expect(isHorizontallyClipped(181, 180)).toBe(false);
  });

  it("reports the first pixel past the rounding tolerance", () => {
    expect(isHorizontallyClipped(182, 180)).toBe(true);
  });

  it("does not report an unmeasured element", () => {
    expect(isHorizontallyClipped(0, 0)).toBe(false);
  });
});
