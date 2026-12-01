import { describe, expect, it } from "bun:test";
import {
  ASPECT_TO_RESOLUTION,
  getPlatformPreset,
  PLATFORM_PRESET_LIST,
  PLATFORM_PRESETS,
  type Resolution,
  resolutionForAspect,
} from "../video-platform-presets";

const EXPECTED_PLATFORMS = [
  "instagram_reels",
  "instagram_feed",
  "tiktok",
  "facebook_feed",
  "youtube_preroll",
  "linkedin",
  "universal",
] as const;

describe("ASPECT_TO_RESOLUTION", () => {
  it("maps the four supported aspect ratios to their resolutions", () => {
    expect(ASPECT_TO_RESOLUTION["9:16"]).toEqual({ width: 1080, height: 1920 });
    expect(ASPECT_TO_RESOLUTION["16:9"]).toEqual({ width: 1920, height: 1080 });
    expect(ASPECT_TO_RESOLUTION["1:1"]).toEqual({ width: 1080, height: 1080 });
    expect(ASPECT_TO_RESOLUTION["4:5"]).toEqual({ width: 1080, height: 1350 });
  });
});

describe("PLATFORM_PRESETS", () => {
  it("covers exactly the seven required platforms", () => {
    expect(Object.keys(PLATFORM_PRESETS).sort()).toEqual([...EXPECTED_PLATFORMS].sort());
    expect(PLATFORM_PRESET_LIST).toHaveLength(7);
  });

  it("keys each preset by its own platform value", () => {
    for (const platform of EXPECTED_PLATFORMS) {
      expect(PLATFORM_PRESETS[platform].platform).toBe(platform);
    }
  });

  it("gives every preset a non-empty label, duration, and safe-zone notes", () => {
    for (const preset of PLATFORM_PRESET_LIST) {
      expect(preset.label.length).toBeGreaterThan(0);
      expect(preset.durationSeconds).toBeGreaterThan(0);
      expect(preset.notes.length).toBeGreaterThan(20);
    }
  });

  it("keeps each preset resolution consistent with the shared aspect map", () => {
    for (const preset of PLATFORM_PRESET_LIST) {
      expect(preset.resolution).toEqual(ASPECT_TO_RESOLUTION[preset.aspectRatio]);
    }
  });

  it("authors distinct notes per platform", () => {
    const notes = PLATFORM_PRESET_LIST.map((p) => p.notes);
    expect(new Set(notes).size).toBe(notes.length);
  });
});

describe("getPlatformPreset", () => {
  it("returns the matching preset for a known platform", () => {
    expect(getPlatformPreset("tiktok")).toBe(PLATFORM_PRESETS.tiktok);
  });

  it("falls back to the universal preset for an unknown platform", () => {
    expect(getPlatformPreset("orkut")).toBe(PLATFORM_PRESETS.universal);
    expect(getPlatformPreset("")).toBe(PLATFORM_PRESETS.universal);
  });
});

describe("resolutionForAspect", () => {
  it("returns the resolution for a known aspect ratio", () => {
    const res: Resolution = resolutionForAspect("16:9");
    expect(res).toEqual({ width: 1920, height: 1080 });
  });

  it("falls back to the 9:16 resolution for an unknown aspect ratio", () => {
    expect(resolutionForAspect("21:9")).toEqual(ASPECT_TO_RESOLUTION["9:16"]);
  });
});
