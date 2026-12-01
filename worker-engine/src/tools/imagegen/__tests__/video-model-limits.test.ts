import { describe, expect, it } from "bun:test";
import { clampVideoParamsForModel, VIDEO_DURATION_BOUNDS_SECONDS, VIDEO_MODEL_LIMITS } from "../video-model-limits.ts";

describe("video-model-limits", () => {
  it("pins the curated catalog ids and their hard constraints", () => {
    expect(VIDEO_MODEL_LIMITS).toEqual({
      "google/veo-3.1-lite": {
        resolutions: ["720p", "1080p"],
        aspectRatios: ["16:9", "9:16"],
        durations: [4, 6, 8],
      },
      "google/veo-3.1-fast": {
        resolutions: ["720p", "1080p"],
        aspectRatios: ["16:9", "9:16"],
        durations: [4, 6, 8],
      },
      "bytedance/seedance-2.5": {
        resolutions: ["720p"],
        aspectRatios: ["16:9", "9:16", "1:1"],
        durationRange: [4, 30],
      },
      "bytedance/seedance-2.0": {
        resolutions: ["720p", "1080p"],
        aspectRatios: ["16:9", "9:16", "1:1"],
        durationRange: [4, 15],
      },
      "bytedance/seedance-2.0-fast": {
        resolutions: ["720p"],
        aspectRatios: ["16:9", "9:16", "1:1"],
        durationRange: [4, 15],
      },
      "kwaivgi/kling-v3.0-pro": {
        resolutions: ["720p"],
        aspectRatios: ["16:9", "9:16", "1:1"],
        durationRange: [3, 15],
      },
      "alibaba/wan-3.0": {
        resolutions: ["720p", "1080p"],
        aspectRatios: ["16:9", "9:16", "1:1"],
        durationRange: [2, 30],
      },
      "alibaba/wan-2.7": {
        resolutions: ["720p", "1080p"],
        aspectRatios: ["16:9", "9:16", "1:1"],
        durationRange: [2, 10],
      },
    });
  });

  it("declares square support only for models with a square provider size", () => {
    expect(VIDEO_MODEL_LIMITS["google/veo-3.1-lite"]?.aspectRatios).toEqual(["16:9", "9:16"]);
    expect(VIDEO_MODEL_LIMITS["google/veo-3.1-fast"]?.aspectRatios).toEqual(["16:9", "9:16"]);
    for (const model of [
      "bytedance/seedance-2.0",
      "bytedance/seedance-2.0-fast",
      "kwaivgi/kling-v3.0-pro",
      "alibaba/wan-3.0",
      "alibaba/wan-2.7",
    ]) {
      expect(VIDEO_MODEL_LIMITS[model]?.aspectRatios).toEqual(["16:9", "9:16", "1:1"]);
    }
  });

  it("keeps a square request square on a model that supports it", () => {
    expect(clampVideoParamsForModel("alibaba/wan-2.7", { aspectRatio: "1:1" }).aspectRatio).toBe("1:1");
    expect(clampVideoParamsForModel("kwaivgi/kling-v3.0-pro", { aspectRatio: "1:1" }).aspectRatio).toBe("1:1");
  });

  it("falls back to the canonical aspect — never a different one — when a model has no square size", () => {
    expect(clampVideoParamsForModel("google/veo-3.1-lite", { aspectRatio: "1:1" }).aspectRatio).toBe("16:9");
    expect(clampVideoParamsForModel("google/veo-3.1-fast", { aspectRatio: "1:1" }).aspectRatio).toBe("16:9");
  });

  it("leaves a supported aspect untouched and defaults an unset one to canonical", () => {
    expect(clampVideoParamsForModel("google/veo-3.1-lite", { aspectRatio: "9:16" }).aspectRatio).toBe("9:16");
    expect(clampVideoParamsForModel("google/veo-3.1-lite", {}).aspectRatio).toBe("16:9");
  });

  it("clamps Seedance 2.0 Fast to 720p and its duration range", () => {
    expect(clampVideoParamsForModel("bytedance/seedance-2.0-fast", { resolution: "1080p", seconds: 20 })).toEqual({
      resolution: "720p",
      aspectRatio: "16:9",
      seconds: 15,
    });
  });

  it("leaves valid resolution + duration untouched (Veo default flow)", () => {
    expect(
      clampVideoParamsForModel("google/veo-3.1-fast", { resolution: "1080p", aspectRatio: "9:16", seconds: 8 }),
    ).toEqual({
      resolution: "1080p",
      aspectRatio: "9:16",
      seconds: 8,
    });
  });

  it("forces Kling v3.0 Pro to 720p even when 1080p is requested", () => {
    expect(clampVideoParamsForModel("kwaivgi/kling-v3.0-pro", { resolution: "1080p", seconds: 6 }).resolution).toBe(
      "720p",
    );
  });

  it("snaps Veo duration to its nearest discrete value, breaking ties toward the shorter clip", () => {
    expect(clampVideoParamsForModel("google/veo-3.1-lite", { seconds: 5 }).seconds).toBe(4);
    expect(clampVideoParamsForModel("google/veo-3.1-lite", { seconds: 7 }).seconds).toBe(6);
    expect(clampVideoParamsForModel("google/veo-3.1-lite", { seconds: 20 }).seconds).toBe(8);
  });

  it("clamps range-limited models into their inclusive bounds", () => {
    expect(clampVideoParamsForModel("kwaivgi/kling-v3.0-pro", { resolution: "720p", seconds: 20 }).seconds).toBe(15);
    expect(clampVideoParamsForModel("alibaba/wan-2.7", { resolution: "720p", seconds: 1 }).seconds).toBe(2);
    expect(clampVideoParamsForModel("alibaba/wan-2.7", { resolution: "720p", seconds: 30 }).seconds).toBe(10);
  });

  it("leaves an unset duration unset (model uses its own default)", () => {
    expect(clampVideoParamsForModel("alibaba/wan-2.7", { resolution: "720p" }).seconds).toBeUndefined();
  });

  it("passes unknown models through unchanged", () => {
    expect(
      clampVideoParamsForModel("some/unlisted-model", { resolution: "1080p", aspectRatio: "1:1", seconds: 99 }),
    ).toEqual({
      resolution: "1080p",
      aspectRatio: "1:1",
      seconds: 99,
    });
  });

  it("derives the duration envelope from the catalog instead of a hardcoded ceiling", () => {
    // Wan starts at 2 seconds; Seedance 2.5 extends the catalog to 30 seconds.
    expect(VIDEO_DURATION_BOUNDS_SECONDS).toEqual([2, 30]);

    const [min, max] = VIDEO_DURATION_BOUNDS_SECONDS;
    for (const limits of Object.values(VIDEO_MODEL_LIMITS)) {
      const [modelMin, modelMax] = limits.durationRange ?? [
        Math.min(...(limits.durations ?? [])),
        Math.max(...(limits.durations ?? [])),
      ];
      expect(modelMin).toBeGreaterThanOrEqual(min);
      expect(modelMax).toBeLessThanOrEqual(max);
    }
  });
});

it("keeps Seedance 2.5 long clips at 720p without widening older Seedance", () => {
  expect(
    clampVideoParamsForModel("bytedance/seedance-2.5", { resolution: "1080p", seconds: 30, aspectRatio: "1:1" }),
  ).toEqual({ resolution: "720p", seconds: 30, aspectRatio: "1:1" });
  expect(clampVideoParamsForModel("bytedance/seedance-2.5", { seconds: 31 }).seconds).toBe(30);
  expect(clampVideoParamsForModel("bytedance/seedance-2.5", { seconds: 2 }).seconds).toBe(4);
  expect(clampVideoParamsForModel("bytedance/seedance-2.0", { seconds: 30 }).seconds).toBe(15);
});
