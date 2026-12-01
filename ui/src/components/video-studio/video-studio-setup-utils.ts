/**
 * Pure form-state math for VideoStudioSetup — the deterministic platform-preset
 * derivation lives here so it stays unit-testable in isolation from React.
 */

import type { VideoAspectRatio, VideoPlatform } from "../../api/video-studio";
import { getPlatformPreset } from "../../lib/video-platform-presets";

export interface VideoSetupSettings {
  platform: VideoPlatform;
  aspectRatio: VideoAspectRatio;
  durationSeconds: number;
  objective: string;
  brandNotes: string;
}

export interface VideoSetupInitialValues {
  platform?: VideoPlatform;
  aspectRatio?: VideoAspectRatio;
  durationSeconds?: number;
  objective?: string | null;
  brandNotes?: string | null;
}

/** Inclusive duration bounds the setup step accepts before normalizing. */
export const MIN_DURATION_SECONDS = 5;
export const MAX_DURATION_SECONDS = 120;

/** Clamp a duration to the supported range, flooring fractional/NaN input. */
export function clampDuration(seconds: number): number {
  if (!Number.isFinite(seconds)) return MIN_DURATION_SECONDS;
  const floored = Math.floor(seconds);
  if (floored < MIN_DURATION_SECONDS) return MIN_DURATION_SECONDS;
  if (floored > MAX_DURATION_SECONDS) return MAX_DURATION_SECONDS;
  return floored;
}

/**
 * Initial form state — partial initial values win over the preset, so a
 * resumed setup keeps the user's prior overrides instead of snapping back to
 * the preset's aspect ratio / duration.
 */
export function deriveInitialSettings(initial?: VideoSetupInitialValues): VideoSetupSettings {
  const preset = getPlatformPreset(initial?.platform ?? "universal");
  return {
    platform: preset.platform,
    aspectRatio: initial?.aspectRatio ?? preset.aspectRatio,
    durationSeconds: clampDuration(initial?.durationSeconds ?? preset.durationSeconds),
    objective: initial?.objective ?? "",
    brandNotes: initial?.brandNotes ?? "",
  };
}

/**
 * Apply a platform selection: aspect ratio + duration snap to that platform's
 * preset; objective / brand notes the user already typed are preserved.
 */
export function applyPlatform(current: VideoSetupSettings, platform: VideoPlatform): VideoSetupSettings {
  const preset = getPlatformPreset(platform);
  return {
    ...current,
    platform: preset.platform,
    aspectRatio: preset.aspectRatio,
    durationSeconds: preset.durationSeconds,
  };
}

/** Sensible defaults for the Skip path — the neutral `universal` preset. */
export function skipDefaults(): VideoSetupSettings {
  const preset = getPlatformPreset("universal");
  return {
    platform: preset.platform,
    aspectRatio: preset.aspectRatio,
    durationSeconds: preset.durationSeconds,
    objective: "",
    brandNotes: "",
  };
}

/** Normalize a draft into the `onComplete` payload — trims text, clamps duration. */
export function finalizeSettings(draft: VideoSetupSettings): VideoSetupSettings {
  return {
    platform: draft.platform,
    aspectRatio: draft.aspectRatio,
    durationSeconds: clampDuration(draft.durationSeconds),
    objective: draft.objective.trim(),
    brandNotes: draft.brandNotes.trim(),
  };
}
