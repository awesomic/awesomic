import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { StorageDriver } from "@/storage/driver.ts";
import type { SampledFrame } from "@/tools/video-quality.ts";
import type { FfmpegRunner } from "./video-export.ts";

const REVIEW_FRACTIONS = [0, 0.25, 0.5, 0.75, 1] as const;
const END_SEEK_MARGIN_SECONDS = 0.04;
// When the absolute tail seek lands past the last decodable frame, ffmpeg exits
// 0 while writing NO output file. Recover the end frame with end-relative
// (`-sseof`) seeks at growing offsets before the last one becomes safe.
const END_SEEK_FALLBACK_OFFSETS = [0.1, 0.25, 0.5, 1] as const;

/** Absolute input seek (`-ss`) or end-relative seek (`-sseof`) for one frame. */
type FrameSeek = { at: number } | { fromEnd: number };

/** Five deterministic evidence timestamps: start, quartiles, and a seekable end frame. */
export function videoReviewSampleTimes(durationSeconds: number): number[] {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error("Visual review requires a positive finite duration");
  }
  return REVIEW_FRACTIONS.map((fraction) => {
    const seconds =
      fraction === 1 ? Math.max(0, durationSeconds - END_SEEK_MARGIN_SECONDS) : durationSeconds * fraction;
    return roundMillis(seconds);
  });
}

export async function sampleVideoFrames(args: {
  driver: StorageDriver;
  storageKey: string;
  durationSeconds: number;
  runFfmpeg: FfmpegRunner;
  workDir: string;
}): Promise<SampledFrame[]> {
  const times = videoReviewSampleTimes(args.durationSeconds);
  await mkdir(args.workDir, { recursive: true });
  try {
    const inputPath = join(args.workDir, "review-input.mp4");
    const stream = await args.driver.getStream(args.storageKey);
    const videoBytes = await new Response(stream).arrayBuffer();
    if (videoBytes.byteLength === 0) throw new Error("Visual review target is empty");
    await writeFile(inputPath, Buffer.from(videoBytes));

    const frames: SampledFrame[] = [];
    for (const [index, atSeconds] of times.entries()) {
      const outputPath = join(args.workDir, `review-frame-${index}.jpg`);
      const isEndFrame = index === times.length - 1;
      // The tail frame retries with end-relative seeks so a container duration
      // that overshoots the last decodable frame can't fail the whole review.
      const attempts: FrameSeek[] = [
        { at: atSeconds },
        ...(isEndFrame ? END_SEEK_FALLBACK_OFFSETS.map((fromEnd) => ({ fromEnd })) : []),
      ];

      let captured: { bytes: Buffer; atSeconds: number } | null = null;
      let lastError = "ffmpeg produced no frame at the requested position";
      for (const seek of attempts) {
        try {
          const bytes = await extractFrame(args.runFfmpeg, inputPath, outputPath, seek);
          if (bytes) {
            captured = { bytes, atSeconds: seekLabelSeconds(seek, args.durationSeconds) };
            break;
          }
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
        }
      }
      if (!captured) {
        throw new Error(`Visual review frame ${index + 1} could not be extracted: ${lastError}`);
      }
      frames.push({
        mediaType: "image/jpeg",
        dataBase64: captured.bytes.toString("base64"),
        atSeconds: captured.atSeconds,
      });
    }
    return frames;
  } finally {
    await rm(args.workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Extract a single JPEG frame. Returns null when ffmpeg exits 0 but writes no
 * usable file — the only reliable "no frame here" signal, since seeking past the
 * last decodable frame is not reported through the exit code. Throws only when
 * ffmpeg itself fails (non-zero exit).
 */
async function extractFrame(
  runFfmpeg: FfmpegRunner,
  inputPath: string,
  outputPath: string,
  seek: FrameSeek,
): Promise<Buffer | null> {
  const result = await runFfmpeg([
    "-y",
    ...seekArgs(seek),
    "-i",
    inputPath,
    "-frames:v",
    "1",
    "-vf",
    "scale='min(1280,iw)':-2",
    "-q:v",
    "3",
    outputPath,
  ]);
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || `ffmpeg exited ${result.exitCode}`);
  }
  const bytes = await readFile(outputPath).catch((error: unknown) => {
    if (isMissingFileError(error)) return null;
    throw error;
  });
  return bytes && bytes.byteLength > 0 ? bytes : null;
}

function seekArgs(seek: FrameSeek): string[] {
  return "fromEnd" in seek ? ["-sseof", (-seek.fromEnd).toFixed(3)] : ["-ss", seek.at.toFixed(3)];
}

/** Best-known captured timestamp for evidence labelling. */
function seekLabelSeconds(seek: FrameSeek, durationSeconds: number): number {
  const seconds = "fromEnd" in seek ? Math.max(0, durationSeconds - seek.fromEnd) : seek.at;
  return roundMillis(seconds);
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT"
  );
}

function roundMillis(seconds: number): number {
  return Math.round(seconds * 1000) / 1000;
}
