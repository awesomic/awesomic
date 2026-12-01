import { describe, expect, it } from "bun:test";
import {
  DEFAULT_VIDEO_NODE_SECONDS,
  normalizeVideoDurationSeconds,
  videoDurationBoundsForModel,
} from "../video-duration-settings";

describe("video duration settings", () => {
  it("restricts Veo clips to the provider's discrete 4, 6, or 8 second durations", () => {
    expect(videoDurationBoundsForModel("google/veo-3.1-lite")).toMatchObject({
      min: 4,
      max: 8,
      step: 2,
      supportedSeconds: [4, 6, 8],
      note: "This model supports 4, 6, or 8 second clips.",
    });
    expect(videoDurationBoundsForModel("google/veo-3.1-fast").supportedSeconds).toEqual([4, 6, 8]);
    expect(normalizeVideoDurationSeconds(3, "google/veo-3.1-fast")).toBe(4);
    expect(normalizeVideoDurationSeconds(5, "google/veo-3.1-lite")).toBe(4);
    expect(normalizeVideoDurationSeconds(6, "google/veo-3.1-lite")).toBe(6);
    expect(normalizeVideoDurationSeconds(7, "google/veo-3.1-lite")).toBe(6);
    expect(normalizeVideoDurationSeconds(9, "google/veo-3.1-lite")).toBe(8);
  });

  it("does not assume a provider constraint for the configurable workspace default", () => {
    expect(videoDurationBoundsForModel("").supportedSeconds).toBeNull();
    expect(normalizeVideoDurationSeconds(5, "")).toBe(5);
  });

  it("takes long-take bounds from the model catalog rather than the model id", () => {
    expect(videoDurationBoundsForModel("bytedance/seedance-2.0")).toMatchObject({
      min: 4,
      max: 15,
      step: 1,
      note: "This model supports 4–15 second clips.",
    });
    expect(videoDurationBoundsForModel("bytedance/seedance-2.0-fast").min).toBe(4);
    expect(videoDurationBoundsForModel("kwaivgi/kling-v3.0-pro")).toMatchObject({ min: 3, max: 15 });
    expect(videoDurationBoundsForModel("alibaba/wan-2.7")).toMatchObject({ min: 2, max: 10 });
    expect(normalizeVideoDurationSeconds(3, "bytedance/seedance-2.0")).toBe(4);
    expect(normalizeVideoDurationSeconds(12, "bytedance/seedance-2.0")).toBe(12);
    expect(normalizeVideoDurationSeconds(99, "bytedance/seedance-2.0")).toBe(15);
    expect(normalizeVideoDurationSeconds(99, "alibaba/wan-2.7")).toBe(10);
  });

  it("keeps unknown models inside the compact Video Studio range", () => {
    expect(videoDurationBoundsForModel("custom/video-model")).toMatchObject({ min: 3, max: 8, supportedSeconds: null });
    expect(normalizeVideoDurationSeconds(0, "custom/video-model")).toBe(3);
    expect(normalizeVideoDurationSeconds(99, "custom/video-model")).toBe(8);
    expect(normalizeVideoDurationSeconds(Number.NaN, "google/veo-3.1-lite")).toBe(DEFAULT_VIDEO_NODE_SECONDS);
  });
});
