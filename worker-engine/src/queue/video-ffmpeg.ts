/**
 * FFmpeg argv builders for the video export job — pure functions, kept out
 * of the worker so the command shape is unit-testable without a binary.
 */

export interface Resolution {
  width: number;
  height: number;
}

const FALLBACK_RESOLUTION: Resolution = { width: 1080, height: 1920 };

const ASPECT_RESOLUTIONS: Record<string, Resolution> = {
  "9:16": FALLBACK_RESOLUTION,
  "16:9": { width: 1920, height: 1080 },
  "1:1": { width: 1080, height: 1080 },
  // Keep in sync with `AspectRatioSchema` in ui/src/api/video-studio.ts
  // and migration 085 — both accept all four ratios.
  "4:5": { width: 1080, height: 1350 },
};

/** Resolve a project aspect ratio to an output resolution. */
export function aspectToResolution(aspectRatio: string): Resolution {
  return ASPECT_RESOLUTIONS[aspectRatio] ?? FALLBACK_RESOLUTION;
}

const TARGET_FPS = 30;

/**
 * Normalize one clip to the target resolution + a common fps/codec —
 * mismatched clips cannot be `-c copy` concatenated, so each is re-encoded.
 */
export function buildNormalizeArgs(inputPath: string, outputPath: string, res: Resolution): string[] {
  const { width, height } = res;
  const filter =
    `scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1`;
  return [
    "-y",
    "-i",
    inputPath,
    "-vf",
    filter,
    "-r",
    String(TARGET_FPS),
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-ar",
    "48000",
    outputPath,
  ];
}

/** Concatenate normalized clips from a concat-demuxer list into one re-encoded file. */
export function buildConcatArgs(listFilePath: string, outputPath: string): string[] {
  return [
    "-y",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    listFilePath,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-movflags",
    "+faststart",
    outputPath,
  ];
}

/** Build the concat-demuxer list file body for the given clip paths. */
export function buildConcatListBody(clipPaths: string[]): string {
  return clipPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join("\n");
}

/**
 * Parse the clip duration (seconds) from `ffmpeg -i <file>` stderr. FFmpeg
 * prints `Duration: HH:MM:SS.ss` to stderr before erroring on the missing
 * output file, so this reads the real length without a separate ffprobe binary.
 * Returns null when no parseable Duration is present (e.g. `Duration: N/A`).
 */
export function parseFfmpegDuration(stderr: string): number | null {
  const m = stderr.match(/Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/);
  if (!m) return null;
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  const seconds = Number(m[3]);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) return null;
  return Math.round((hours * 3600 + minutes * 60 + seconds) * 100) / 100;
}
