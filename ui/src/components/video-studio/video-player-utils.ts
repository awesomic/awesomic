/**
 * Pure presentational math for VideoPlayer — kept out of the component so the
 * timecode / scrubber / aspect-frame logic is unit-testable in isolation.
 */

// Keep in sync with `AspectRatioSchema` in `ui/src/api/video-studio.ts` —
// project records may carry any of these four ratios.
export type VideoAspectRatio = "16:9" | "9:16" | "1:1" | "4:5";

export const VIDEO_ASPECT_RATIOS: readonly VideoAspectRatio[] = ["16:9", "9:16", "1:1", "4:5"];

/** Mode the player is previewing — an individual clip vs the assembled video. */
export type VideoPreviewMode = "clip" | "final";

const ASPECT_DIMENSIONS: Record<VideoAspectRatio, { width: number; height: number }> = {
  "16:9": { width: 16, height: 9 },
  "9:16": { width: 9, height: 16 },
  "1:1": { width: 1, height: 1 },
  "4:5": { width: 4, height: 5 },
};

/**
 * Format a playback position as `m:ss` (or `h:mm:ss` past an hour).
 * Tolerates NaN/Infinity/negative input — a fresh `<video>` reports `NaN`
 * duration until metadata loads, and that must render as `0:00`, not `NaN`.
 */
export function formatTimecode(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const ss = s.toString().padStart(2, "0");
  if (h > 0) return `${h}:${m.toString().padStart(2, "0")}:${ss}`;
  return `${m}:${ss}`;
}

/** Clamp an arbitrary number into the inclusive `0..1` scrubber range. */
export function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

/**
 * Pointer X within a scrubber track → a `0..1` fraction. `clientX` and the
 * track rect both come from the same coordinate space (`getBoundingClientRect`).
 */
export function fractionFromPointer(clientX: number, track: { left: number; width: number }): number {
  if (track.width <= 0) return 0;
  return clampFraction((clientX - track.left) / track.width);
}

/** Map a `0..1` scrubber fraction onto a seek time in seconds. */
export function timeFromFraction(fraction: number, duration: number): number {
  if (!Number.isFinite(duration) || duration <= 0) return 0;
  return clampFraction(fraction) * duration;
}

/** Played fraction `0..1` for the progress fill, given the current head. */
export function playedFraction(currentTime: number, duration: number): number {
  if (!Number.isFinite(duration) || duration <= 0) return 0;
  return clampFraction(currentTime / duration);
}

/**
 * CSS `aspect-ratio` value for the chosen frame. Returned as a string so it
 * drops straight into an inline style without arbitrary Tailwind values.
 */
export function aspectRatioValue(aspect: VideoAspectRatio): string {
  const { width, height } = ASPECT_DIMENSIONS[aspect];
  return `${width} / ${height}`;
}
