import { describe, expect, it } from "bun:test";
import { PLATFORM_PRESETS } from "../../../lib/video-platform-presets";
import {
  applyPlatform,
  clampDuration,
  deriveInitialSettings,
  finalizeSettings,
  MAX_DURATION_SECONDS,
  MIN_DURATION_SECONDS,
  skipDefaults,
} from "../video-studio-setup-utils";

describe("clampDuration", () => {
  it("passes values inside the supported range", () => {
    expect(clampDuration(15)).toBe(15);
    expect(clampDuration(MIN_DURATION_SECONDS)).toBe(MIN_DURATION_SECONDS);
    expect(clampDuration(MAX_DURATION_SECONDS)).toBe(MAX_DURATION_SECONDS);
  });

  it("clamps out-of-range values to the nearest bound", () => {
    expect(clampDuration(1)).toBe(MIN_DURATION_SECONDS);
    expect(clampDuration(999)).toBe(MAX_DURATION_SECONDS);
  });

  it("floors fractional input and falls back for non-finite input", () => {
    expect(clampDuration(30.9)).toBe(30);
    expect(clampDuration(Number.NaN)).toBe(MIN_DURATION_SECONDS);
  });
});

describe("deriveInitialSettings", () => {
  it("returns the universal preset when no initial values are given", () => {
    const settings = deriveInitialSettings();
    expect(settings).toEqual({
      platform: "universal",
      aspectRatio: PLATFORM_PRESETS.universal.aspectRatio,
      durationSeconds: PLATFORM_PRESETS.universal.durationSeconds,
      objective: "",
      brandNotes: "",
    });
  });

  it("seeds aspect ratio and duration from the initial platform's preset", () => {
    const settings = deriveInitialSettings({ platform: "tiktok" });
    expect(settings.platform).toBe("tiktok");
    expect(settings.aspectRatio).toBe(PLATFORM_PRESETS.tiktok.aspectRatio);
    expect(settings.durationSeconds).toBe(PLATFORM_PRESETS.tiktok.durationSeconds);
  });

  it("keeps explicit overrides over the preset and clamps the duration", () => {
    const settings = deriveInitialSettings({
      platform: "youtube_preroll",
      aspectRatio: "1:1",
      durationSeconds: 500,
      objective: "Drive signups",
      brandNotes: "Use brand blue",
    });
    expect(settings.aspectRatio).toBe("1:1");
    expect(settings.durationSeconds).toBe(MAX_DURATION_SECONDS);
    expect(settings.objective).toBe("Drive signups");
    expect(settings.brandNotes).toBe("Use brand blue");
  });

  it("coerces null objective / brand notes to empty strings", () => {
    const settings = deriveInitialSettings({ objective: null, brandNotes: null });
    expect(settings.objective).toBe("");
    expect(settings.brandNotes).toBe("");
  });
});

describe("applyPlatform", () => {
  it("snaps aspect ratio and duration to the new platform's preset", () => {
    const base = deriveInitialSettings({ platform: "youtube_preroll" });
    const next = applyPlatform(base, "instagram_reels");
    expect(next.platform).toBe("instagram_reels");
    expect(next.aspectRatio).toBe(PLATFORM_PRESETS.instagram_reels.aspectRatio);
    expect(next.durationSeconds).toBe(PLATFORM_PRESETS.instagram_reels.durationSeconds);
  });

  it("preserves objective and brand notes the user already typed", () => {
    const base = { ...deriveInitialSettings(), objective: "Launch teaser", brandNotes: "Bold serif" };
    const next = applyPlatform(base, "linkedin");
    expect(next.objective).toBe("Launch teaser");
    expect(next.brandNotes).toBe("Bold serif");
  });
});

describe("skipDefaults", () => {
  it("returns the universal preset with empty text fields", () => {
    expect(skipDefaults()).toEqual({
      platform: "universal",
      aspectRatio: PLATFORM_PRESETS.universal.aspectRatio,
      durationSeconds: PLATFORM_PRESETS.universal.durationSeconds,
      objective: "",
      brandNotes: "",
    });
  });
});

describe("finalizeSettings", () => {
  it("trims text fields and clamps the duration", () => {
    const draft = {
      platform: "tiktok" as const,
      aspectRatio: "9:16" as const,
      durationSeconds: 240,
      objective: "  Promote sale  ",
      brandNotes: "  Keep it punchy  ",
    };
    expect(finalizeSettings(draft)).toEqual({
      platform: "tiktok",
      aspectRatio: "9:16",
      durationSeconds: MAX_DURATION_SECONDS,
      objective: "Promote sale",
      brandNotes: "Keep it punchy",
    });
  });
});
