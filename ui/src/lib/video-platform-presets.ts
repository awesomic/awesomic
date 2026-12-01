/**
 * Platform preset table for the AI Video Studio setup step.
 *
 * Selecting a platform presets aspect ratio + duration; the user may override
 * either. Resolution derives from the aspect ratio via the shared
 * `ASPECT_TO_RESOLUTION` map. The per-platform `notes` are NOT derivable —
 * safe-zone / best-practice guidance authored per platform.
 */

import type { VideoAspectRatio, VideoPlatform } from "../api/video-studio";

export interface Resolution {
  width: number;
  height: number;
}

export interface PlatformPreset {
  platform: VideoPlatform;
  /** Human label for the setup-step picker. */
  label: string;
  aspectRatio: VideoAspectRatio;
  durationSeconds: number;
  resolution: Resolution;
  /** Safe-zone / best-practice guidance — not derivable, stored per platform. */
  notes: string;
}

/** Shared aspect->resolution map; the backend normalize step uses the same values. */
export const ASPECT_TO_RESOLUTION: Record<VideoAspectRatio, Resolution> = {
  "9:16": { width: 1080, height: 1920 },
  "16:9": { width: 1920, height: 1080 },
  "1:1": { width: 1080, height: 1080 },
  "4:5": { width: 1080, height: 1350 },
};

export const PLATFORM_PRESETS: Record<VideoPlatform, PlatformPreset> = {
  instagram_reels: {
    platform: "instagram_reels",
    label: "Instagram Reels",
    aspectRatio: "9:16",
    durationSeconds: 30,
    resolution: ASPECT_TO_RESOLUTION["9:16"],
    notes:
      "Full-bleed 9:16. Keep titles and logos clear of the top ~250px and bottom ~420px — the caption, audio attribution, and action rail overlap that zone. Hook the viewer in the first 3s; Reels autoplay muted, so reinforce the message with on-screen text.",
  },
  instagram_feed: {
    platform: "instagram_feed",
    label: "Instagram Feed",
    aspectRatio: "4:5",
    durationSeconds: 30,
    resolution: ASPECT_TO_RESOLUTION["4:5"],
    notes:
      "4:5 portrait is the tallest crop the feed renders at full size — 1:1 also works but yields less screen height. Plays muted with native controls; design for sound-off and keep key content centered, away from the rounded card corners.",
  },
  tiktok: {
    platform: "tiktok",
    label: "TikTok",
    aspectRatio: "9:16",
    durationSeconds: 30,
    resolution: ASPECT_TO_RESOLUTION["9:16"],
    notes:
      "Full-screen 9:16. The right-side action rail and the bottom caption/handle block cover roughly the lower-right third — keep captions and branding out of it. Native, vertical, and fast-paced; a strong first second is critical.",
  },
  facebook_feed: {
    platform: "facebook_feed",
    label: "Facebook Feed",
    aspectRatio: "1:1",
    durationSeconds: 30,
    resolution: ASPECT_TO_RESOLUTION["1:1"],
    notes:
      "Square 1:1 maximizes feed real estate on both mobile and desktop. Autoplays muted — burn in captions. Front-load the message: feed scroll speed gives a video only a couple of seconds to land.",
  },
  youtube_preroll: {
    platform: "youtube_preroll",
    label: "YouTube Pre-roll",
    aspectRatio: "16:9",
    durationSeconds: 15,
    resolution: ASPECT_TO_RESOLUTION["16:9"],
    notes:
      "Standard 16:9 landscape. Skippable ads can be skipped after 5s — deliver the brand and hook before then. The bottom-right holds the skip button and ad badge; keep that corner free of critical content.",
  },
  linkedin: {
    platform: "linkedin",
    label: "LinkedIn",
    aspectRatio: "1:1",
    durationSeconds: 30,
    resolution: ASPECT_TO_RESOLUTION["1:1"],
    notes:
      "Square 1:1 performs best in the LinkedIn feed; 16:9 is acceptable for desktop-first audiences. Autoplays muted — captions are essential. Keep a professional, value-first tone and front-load the takeaway.",
  },
  universal: {
    platform: "universal",
    label: "Universal",
    aspectRatio: "9:16",
    durationSeconds: 15,
    resolution: ASPECT_TO_RESOLUTION["9:16"],
    notes:
      "Neutral 9:16 default for cross-platform reuse. Keep titles and logos within the central safe area so the video survives a center crop to 1:1 or 4:5 without losing key content.",
  },
};

/** Ordered platform list for the setup-step picker. */
export const PLATFORM_PRESET_LIST: PlatformPreset[] = [
  PLATFORM_PRESETS.instagram_reels,
  PLATFORM_PRESETS.instagram_feed,
  PLATFORM_PRESETS.tiktok,
  PLATFORM_PRESETS.facebook_feed,
  PLATFORM_PRESETS.youtube_preroll,
  PLATFORM_PRESETS.linkedin,
  PLATFORM_PRESETS.universal,
];

/** Preset for a platform; falls back to `universal` for an unknown value. */
export function getPlatformPreset(platform: string): PlatformPreset {
  return PLATFORM_PRESETS[platform as VideoPlatform] ?? PLATFORM_PRESETS.universal;
}

/** Resolution for an aspect ratio; falls back to the `9:16` resolution. */
export function resolutionForAspect(aspectRatio: string): Resolution {
  return ASPECT_TO_RESOLUTION[aspectRatio as VideoAspectRatio] ?? ASPECT_TO_RESOLUTION["9:16"];
}
