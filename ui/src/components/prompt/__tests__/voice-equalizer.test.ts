import { describe, expect, test } from "bun:test";
import { barLength, binIndexForBar, resolveBarLayout } from "../voice-equalizer";

describe("resolveBarLayout", () => {
  test("fits and centers bars within the width", () => {
    // pitch = 2 + 4 = 6; (100 + 4) / 6 = 17.33 → 17 bars; used = 17*6 - 4 = 98.
    const layout = resolveBarLayout(100, 2, 4);
    expect(layout.count).toBe(17);
    expect(layout.pitch).toBe(6);
    expect(layout.startX).toBeCloseTo(1, 6);
  });

  test("returns no bars for a zero width", () => {
    expect(resolveBarLayout(0, 2, 4)).toEqual({ count: 0, pitch: 6, startX: 0 });
  });
});

describe("binIndexForBar", () => {
  test("maps the first bar to bin 0 and the last to the top of the usable range", () => {
    // binCount 512, spectrumFraction 0.6 → usable 307 → top index 306.
    expect(binIndexForBar(0, 20, 512)).toBe(0);
    expect(binIndexForBar(19, 20, 512)).toBe(306);
  });

  test("stays within bounds and handles degenerate inputs", () => {
    expect(binIndexForBar(0, 1, 512)).toBe(0);
    expect(binIndexForBar(5, 10, 0)).toBe(0);
    const idx = binIndexForBar(4, 10, 64);
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(idx).toBeLessThanOrEqual(Math.floor(64 * 0.6) - 1);
  });
});

describe("barLength", () => {
  test("scales linearly between the floor and the max", () => {
    expect(barLength(0, 40, 2)).toBe(2);
    expect(barLength(1, 40, 2)).toBe(40);
    expect(barLength(0.5, 40, 2)).toBe(20);
  });

  test("clamps out-of-range magnitudes", () => {
    expect(barLength(-1, 40, 2)).toBe(2);
    expect(barLength(2, 40, 2)).toBe(40);
  });
});
