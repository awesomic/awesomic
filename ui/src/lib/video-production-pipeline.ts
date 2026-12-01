export const VIDEO_PRODUCTION_PIPELINE = "video_production" as const;

export const VIDEO_PRODUCTION_PHASES = [
  "research",
  "scriptwriting",
  "visual_direction",
  "scene_generation",
  "video_assembly",
  "quality_review",
] as const;

export type VideoProductionPhase = (typeof VIDEO_PRODUCTION_PHASES)[number];

export interface VideoProductionPhaseMeta {
  label: string;
  purpose: string;
}

export const VIDEO_PRODUCTION_PHASE_META: Record<VideoProductionPhase, VideoProductionPhaseMeta> = {
  research: {
    label: "Research",
    purpose: "Audience, platform, brand, and reference context.",
  },
  scriptwriting: {
    label: "Scriptwriting",
    purpose: "Narrative beats, timing, and on-screen copy.",
  },
  visual_direction: {
    label: "Visual direction",
    purpose: "Style, pacing, keyframes, transitions, and continuity.",
  },
  scene_generation: {
    label: "Scene generation",
    purpose: "Source images and video shots for each scene.",
  },
  video_assembly: {
    label: "Video assembly",
    purpose: "Clip order, captions, audio notes, and export settings.",
  },
  quality_review: {
    label: "Metadata checks",
    purpose: "Validate setup, duration, aspect, and declared creative guardrails before visual review.",
  },
};
