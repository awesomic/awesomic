/**
 * Clip-assembly export for the video worker — stages each clip, normalizes
 * it to a common resolution/fps/codec, concatenates via FFmpeg, validates
 * the output. `runFfmpeg` is injected so this is testable without the binary.
 */

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { StorageDriver } from "@/storage/driver.ts";
import {
  aspectToResolution,
  buildConcatArgs,
  buildConcatListBody,
  buildNormalizeArgs,
  parseFfmpegDuration,
} from "./video-ffmpeg.ts";

export interface FfmpegResult {
  exitCode: number;
  stderr: string;
}

/** Runs `ffmpeg` with the given argv. Injected so export tests need no binary. */
export type FfmpegRunner = (args: string[]) => Promise<FfmpegResult>;

export interface ExportClipInput {
  id: string;
  storage_path: string;
}

export interface ExportClipsArgs {
  clips: ExportClipInput[];
  aspectRatio: string;
  driver: StorageDriver;
  runFfmpeg: FfmpegRunner;
  /** Scratch directory for staged + normalized clips and the final output. */
  workDir: string;
}

export interface ExportClipsResult {
  bytes: ArrayBuffer;
}

const DEFAULT_FFMPEG_BINARY = "ffmpeg";

/** Production FFmpeg runner — spawns the binary; ENOENT surfaces as a clear error. */
export async function spawnFfmpegRunner(args: string[], binary = DEFAULT_FFMPEG_BINARY): Promise<FfmpegResult> {
  try {
    const proc = Bun.spawn([binary, ...args], { stdout: "ignore", stderr: "pipe" });
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;
    return { exitCode, stderr };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("ENOENT") || message.toLowerCase().includes("not found")) {
      throw new Error("FFmpeg is not installed on the worker — clip export is unavailable.");
    }
    throw new Error(`Failed to launch FFmpeg: ${message}`);
  }
}

/** Stage, normalize, concat, validate. Cleans the work dir on the way out. */
export async function exportClips(args: ExportClipsArgs): Promise<ExportClipsResult> {
  const { clips, aspectRatio, driver, runFfmpeg, workDir } = args;
  if (clips.length === 0) throw new Error("No clips to export");
  const resolution = aspectToResolution(aspectRatio);
  await mkdir(workDir, { recursive: true });
  try {
    const normalizedPaths: string[] = [];
    for (let i = 0; i < clips.length; i++) {
      const clip = clips[i] as ExportClipInput;
      const rawPath = join(workDir, `raw-${i}.mp4`);
      await stageClip(driver, clip.storage_path, rawPath);
      const normPath = join(workDir, `norm-${i}.mp4`);
      const norm = await runFfmpeg(buildNormalizeArgs(rawPath, normPath, resolution));
      if (norm.exitCode !== 0) {
        throw new Error(`FFmpeg failed to normalize clip ${i + 1}: ${tailLines(norm.stderr)}`);
      }
      normalizedPaths.push(normPath);
    }

    const listPath = join(workDir, "concat.txt");
    await writeFile(listPath, buildConcatListBody(normalizedPaths), "utf8");
    const outputPath = join(workDir, "final.mp4");
    const concat = await runFfmpeg(buildConcatArgs(listPath, outputPath));
    if (concat.exitCode !== 0) {
      throw new Error(`FFmpeg failed to assemble the export: ${tailLines(concat.stderr)}`);
    }

    const bytes = await readFile(outputPath);
    if (bytes.byteLength === 0) {
      throw new Error("FFmpeg produced an empty export file");
    }
    return { bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Probe a local clip's duration (seconds) via `ffmpeg -i` — no separate ffprobe
 * binary. `ffmpeg -i` exits non-zero with no output file but prints `Duration:`
 * to stderr first. Never throws (returns null on failure) so probing a clip's
 * length can never fail the generation job.
 */
export async function probeDurationSeconds(path: string, runFfmpeg: FfmpegRunner): Promise<number | null> {
  try {
    const { stderr } = await runFfmpeg(["-i", path]);
    return parseFfmpegDuration(stderr);
  } catch {
    return null;
  }
}

/** Copy a clip's bytes from the storage driver to a local path for FFmpeg. */
async function stageClip(driver: StorageDriver, storageKey: string, destPath: string): Promise<void> {
  const stream = await driver.getStream(storageKey);
  const bytes = await new Response(stream).arrayBuffer();
  if (bytes.byteLength === 0) throw new Error(`Clip ${storageKey} is empty on disk`);
  await writeFile(destPath, Buffer.from(bytes));
}

/** Keep only the last few stderr lines so error columns stay readable. */
function tailLines(stderr: string, count = 3): string {
  const lines = stderr.trim().split("\n").filter(Boolean);
  return lines.slice(-count).join(" | ") || "no FFmpeg output";
}
