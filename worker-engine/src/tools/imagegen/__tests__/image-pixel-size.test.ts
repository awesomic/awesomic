import { describe, expect, test } from "bun:test";
import { describeImagePixelSizeRules, fitImagePixelSize, type ImagePixelSizeRules } from "../image-pixel-size.ts";

// OpenAI's published custom-size limits for GPT Image 2 / 2.5.
const GPT_RULES: ImagePixelSizeRules = {
  multipleOf: 16,
  maxEdge: 3840,
  maxAspectRatio: 3,
  minPixels: 655_360,
  maxPixels: 8_294_400,
};

function parse(size: string): [number, number] {
  const [w, h] = size.split("x").map(Number);
  return [w ?? 0, h ?? 0];
}

function satisfies(size: string, rules: ImagePixelSizeRules): boolean {
  const [w, h] = parse(size);
  const long = Math.max(w, h);
  const short = Math.min(w, h);
  return (
    w % rules.multipleOf === 0 &&
    h % rules.multipleOf === 0 &&
    long <= rules.maxEdge &&
    long <= short * rules.maxAspectRatio &&
    w * h >= rules.minPixels &&
    w * h <= rules.maxPixels
  );
}

describe("fitImagePixelSize", () => {
  // Production failure 14–16.10: OpenRouter 400 "Invalid size '1920x1080'.
  // Width and height must both be divisible by 16."
  test("rounds a side that is not divisible by 16 to the nearest multiple", () => {
    expect(fitImagePixelSize("1920x1080", GPT_RULES)).toBe("1920x1088");
    expect(fitImagePixelSize("1080x1920", GPT_RULES)).toBe("1088x1920");
    expect(fitImagePixelSize("1200x628", GPT_RULES)).toBe("1200x624");
  });

  test("an equidistant side rounds up, so the agent can crop to the exact placement", () => {
    expect(fitImagePixelSize("1080x1080", GPT_RULES)).toBe("1088x1088");
  });

  // Production failure: 3840x3840 "exceeds the current pixel budget".
  test("scales an over-budget size down to the pixel budget, keeping its shape", () => {
    expect(fitImagePixelSize("3840x3840", GPT_RULES)).toBe("2880x2880");
    expect(fitImagePixelSize("4096x2304", GPT_RULES)).toBe("3840x2160");
  });

  test("scales an under-budget size up to the minimum pixel count", () => {
    const fitted = fitImagePixelSize("1024x576", GPT_RULES);
    expect(satisfies(fitted, GPT_RULES)).toBe(true);
    const [w, h] = parse(fitted);
    expect(Math.abs(w / h - 16 / 9)).toBeLessThan(0.02);
  });

  test("narrows a shape beyond the widest allowed ratio", () => {
    const fitted = fitImagePixelSize("3840x1080", GPT_RULES);
    expect(satisfies(fitted, GPT_RULES)).toBe(true);
    const [w, h] = parse(fitted);
    expect(w).toBeGreaterThan(h);
  });

  test("leaves an already-valid size untouched", () => {
    for (const size of ["1536x1024", "1024x1024", "2048x1152", "3840x2160", "1024x640", "3072x1024"]) {
      expect(fitImagePixelSize(size, GPT_RULES)).toBe(size);
    }
  });

  test("passes through values that are not WIDTHxHEIGHT pixels for the provider to judge", () => {
    // OpenRouter also accepts tiers ("2K") and "auto" in `size`.
    for (const size of ["auto", "2K", "1536 x 1024", "0x1024", "large"]) {
      expect(fitImagePixelSize(size, GPT_RULES)).toBe(size);
    }
  });

  test("every requested pixel size in a wide grid lands inside the rules", () => {
    const failures: string[] = [];
    for (let w = 64; w <= 6000; w += 37) {
      for (let h = 64; h <= 6000; h += 41) {
        const fitted = fitImagePixelSize(`${w}x${h}`, GPT_RULES);
        if (!satisfies(fitted, GPT_RULES)) failures.push(`${w}x${h} -> ${fitted}`);
      }
    }
    expect(failures).toEqual([]);
  });
});

test("describeImagePixelSizeRules derives the agent-facing reason from the rules", () => {
  expect(describeImagePixelSizeRules(GPT_RULES)).toBe(
    "width and height divisible by 16, each side at most 3840 px, aspect ratio within 3:1, 655360–8294400 total pixels",
  );
});
