import { describe, expect, test } from "bun:test";
import {
  isVideoProductionPhase,
  VIDEO_PRODUCTION_PHASE_META,
  VIDEO_PRODUCTION_PHASES,
  VIDEO_PRODUCTION_PIPELINE,
} from "../video-production-pipeline.ts";

function exportedStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(exportedStrings);
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, entry]) => [key, ...exportedStrings(entry)]);
}

describe("video production pipeline metadata", () => {
  test("uses the generic video_production pipeline name and exact phase order", () => {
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

  test("defines label and purpose copy for every phase", () => {
    for (const phase of VIDEO_PRODUCTION_PHASES) {
      expect(VIDEO_PRODUCTION_PHASE_META[phase].label.length).toBeGreaterThan(0);
      expect(VIDEO_PRODUCTION_PHASE_META[phase].purpose.length).toBeGreaterThan(0);
      expect(isVideoProductionPhase(phase)).toBe(true);
    }
    expect(isVideoProductionPhase("video_ad_production")).toBe(false);
  });

  test("exports no ad-specific infrastructure strings", () => {
    const allStrings = exportedStrings({
      VIDEO_PRODUCTION_PIPELINE,
      VIDEO_PRODUCTION_PHASES,
      VIDEO_PRODUCTION_PHASE_META,
    }).join("\n");

    expect(allStrings).not.toContain("video_ad_production");
    expect(VIDEO_PRODUCTION_PHASES.join(" ")).not.toMatch(/\b(hook|body|cta)\b/i);
    expect(Object.keys(VIDEO_PRODUCTION_PHASE_META).join(" ")).not.toMatch(/\b(hook|body|cta)\b/i);
  });
});
