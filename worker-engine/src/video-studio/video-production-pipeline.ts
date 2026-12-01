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
    purpose: "Collect audience, platform, brand, and reference context for the video brief.",
  },
  scriptwriting: {
    label: "Scriptwriting",
    purpose: "Shape the narrative beats, timing, and on-screen copy for the short-form video.",
  },
  visual_direction: {
    label: "Visual direction",
    purpose: "Define style, keyframes, pacing, transitions, and continuity rules before generation.",
  },
  scene_generation: {
    label: "Scene generation",
    purpose: "Create or select source images and video shots that match the approved direction.",
  },
  video_assembly: {
    label: "Video assembly",
    purpose: "Arrange clips, timing, captions, audio notes, and export settings into a final sequence.",
  },
  quality_review: {
    label: "Quality review",
    purpose: "Check coherence, objective clarity, platform fit, safe zones, and delivery readiness.",
  },
};

const VIDEO_PRODUCTION_PHASE_SET = new Set<string>(VIDEO_PRODUCTION_PHASES);

export function isVideoProductionPhase(value: unknown): value is VideoProductionPhase {
  return typeof value === "string" && VIDEO_PRODUCTION_PHASE_SET.has(value);
}
