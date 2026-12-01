/**
 * Unit tests for the clip-assembly export step. No FFmpeg binary, no DB —
 * `runFfmpeg` is injected so error branches (normalize fail, concat fail,
 * empty output) are exercised directly. `spawnFfmpegRunner` is tested
 * against an explicitly missing binary — it surfaces as an actionable error.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StorageDriver } from "@/storage/driver.ts";
import { exportClips, type FfmpegRunner, spawnFfmpegRunner } from "../video-export.ts";

/** Storage driver stub — every `getStream` yields the same canned clip bytes. */
function fakeDriver(bytes = "clip-bytes"): StorageDriver {
  return {
    kind: "local",
    put: async () => ({ etag: "etag" }),
    getStream: async () => new Response(Buffer.from(bytes)).body as ReadableStream,
    head: async () => null,
    delete: async () => {},
    copy: async () => {},
  };
}

const okFfmpeg: FfmpegRunner = async () => ({ exitCode: 0, stderr: "" });

const clips = [
  { id: "a", storage_path: "k/a.mp4" },
  { id: "b", storage_path: "k/b.mp4" },
];

describe("exportClips", () => {
  let workDir: string;

  afterEach(async () => {
    if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
  });

  test("throws when there are no clips to export", async () => {
    workDir = await mkdtemp(join(tmpdir(), "vexp-"));
    await expect(
      exportClips({ clips: [], aspectRatio: "9:16", driver: fakeDriver(), runFfmpeg: okFfmpeg, workDir }),
    ).rejects.toThrow("No clips to export");
  });

  test("throws and cleans the work dir when normalize exits non-zero", async () => {
    workDir = await mkdtemp(join(tmpdir(), "vexp-"));
    const runFfmpeg: FfmpegRunner = async () => ({ exitCode: 1, stderr: "scale failed\nbad input" });
    await expect(exportClips({ clips, aspectRatio: "16:9", driver: fakeDriver(), runFfmpeg, workDir })).rejects.toThrow(
      "FFmpeg failed to normalize clip 1: scale failed | bad input",
    );
    // `finally` removed the scratch dir on the failure path.
    await expect(readdir(workDir)).rejects.toThrow();
  });

  test("throws when the concat step exits non-zero", async () => {
    workDir = await mkdtemp(join(tmpdir(), "vexp-"));
    let call = 0;
    // Two normalize passes succeed; the third call (concat) fails.
    const runFfmpeg: FfmpegRunner = async () => {
      call += 1;
      return call <= 2 ? { exitCode: 0, stderr: "" } : { exitCode: 1, stderr: "concat demuxer error" };
    };
    await expect(exportClips({ clips, aspectRatio: "1:1", driver: fakeDriver(), runFfmpeg, workDir })).rejects.toThrow(
      "FFmpeg failed to assemble the export: concat demuxer error",
    );
  });

  test("reports 'no FFmpeg output' when stderr is blank on failure", async () => {
    workDir = await mkdtemp(join(tmpdir(), "vexp-"));
    const runFfmpeg: FfmpegRunner = async () => ({ exitCode: 2, stderr: "   \n  " });
    await expect(exportClips({ clips, aspectRatio: "9:16", driver: fakeDriver(), runFfmpeg, workDir })).rejects.toThrow(
      "no FFmpeg output",
    );
  });

  test("throws when FFmpeg produced an empty output file", async () => {
    workDir = await mkdtemp(join(tmpdir(), "vexp-"));
    let call = 0;
    // Normalize passes write nothing; concat writes a zero-byte final.mp4.
    const runFfmpeg: FfmpegRunner = async (args) => {
      call += 1;
      if (call > 2) await Bun.write(args[args.length - 1] as string, "");
      return { exitCode: 0, stderr: "" };
    };
    await expect(exportClips({ clips, aspectRatio: "9:16", driver: fakeDriver(), runFfmpeg, workDir })).rejects.toThrow(
      "FFmpeg produced an empty export file",
    );
  });

  test("throws when a staged clip is empty on disk", async () => {
    workDir = await mkdtemp(join(tmpdir(), "vexp-"));
    await expect(
      exportClips({ clips, aspectRatio: "9:16", driver: fakeDriver(""), runFfmpeg: okFfmpeg, workDir }),
    ).rejects.toThrow("is empty on disk");
  });

  test("returns the concatenated bytes on a clean run", async () => {
    workDir = await mkdtemp(join(tmpdir(), "vexp-"));
    const runFfmpeg: FfmpegRunner = async (args) => {
      const out = args[args.length - 1];
      if (typeof out === "string" && out.endsWith("final.mp4")) await Bun.write(out, "final-mp4-bytes");
      return { exitCode: 0, stderr: "" };
    };
    const result = await exportClips({ clips, aspectRatio: "9:16", driver: fakeDriver(), runFfmpeg, workDir });
    expect(new TextDecoder().decode(result.bytes)).toBe("final-mp4-bytes");
  });
});

describe("spawnFfmpegRunner", () => {
  test("surfaces a missing FFmpeg binary as an actionable error", async () => {
    await expect(spawnFfmpegRunner(["-version"], "__awesomic_missing_ffmpeg_for_test__")).rejects.toThrow(
      "FFmpeg is not installed on the worker — clip export is unavailable.",
    );
  });
});
