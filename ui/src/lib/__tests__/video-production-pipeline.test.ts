import { describe, expect, it } from "bun:test";
import {
  VIDEO_PRODUCTION_PHASE_META,
  VIDEO_PRODUCTION_PHASES,
  VIDEO_PRODUCTION_PIPELINE,
} from "../video-production-pipeline";

describe("video production pipeline labels", () => {
  it("surfaces the generic video_production phases in order", () => {
    expect(VIDEO_PRODUCTION_PIPELINE).toBe("video_production");
    expect(VIDEO_PRODUCTION_PHASES).toEqual([
      "research",
      "scriptwriting",
      "visual_direction",
      "scene_generation",
      "video_assembly",
      "quality_review",
    ]);
  });

  it("uses user-facing labels for every phase", () => {
    expect(VIDEO_PRODUCTION_PHASE_META.research.label).toBe("Research");
    expect(VIDEO_PRODUCTION_PHASE_META.scriptwriting.label).toBe("Scriptwriting");
    expect(VIDEO_PRODUCTION_PHASE_META.visual_direction.label).toBe("Visual direction");
    expect(VIDEO_PRODUCTION_PHASE_META.scene_generation.label).toBe("Scene generation");
    expect(VIDEO_PRODUCTION_PHASE_META.video_assembly.label).toBe("Video assembly");
    expect(VIDEO_PRODUCTION_PHASE_META.quality_review.label).toBe("Metadata checks");
  });
});
