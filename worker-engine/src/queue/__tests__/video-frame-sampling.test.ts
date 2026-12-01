import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { StorageDriver } from "@/storage/driver.ts";
import { sampleVideoFrames, videoReviewSampleTimes } from "../video-frame-sampling.ts";

function driverReturning(bytes: Uint8Array): StorageDriver {
  return {
    kind: "local",
    put: async () => ({ etag: "unused" }),
    getStream: async () => new Response(Buffer.from(bytes)).body as ReadableStream,
    head: async () => null,
    delete: async () => {},
    copy: async () => {},
  };
}

describe("videoReviewSampleTimes", () => {
  test("returns start, quartiles, and a seekable end frame", () => {
    expect(videoReviewSampleTimes(10)).toEqual([0, 2.5, 5, 7.5, 9.96]);
  });

  test("rejects missing and invalid durations", () => {
    expect(() => videoReviewSampleTimes(0)).toThrow("positive finite duration");
    expect(() => videoReviewSampleTimes(Number.NaN)).toThrow("positive finite duration");
  });
});

describe("sampleVideoFrames", () => {
  test("extracts five labelled non-empty JPEG frames and removes scratch files", async () => {
    const workDir = join(import.meta.dir, `.tmp-video-frame-sampling-${crypto.randomUUID()}`);
    const calls: string[][] = [];

    const frames = await sampleVideoFrames({
      driver: driverReturning(new Uint8Array([1, 2, 3])),
      storageKey: "video/projects/final.mp4",
      durationSeconds: 8,
      workDir,
      runFfmpeg: async (args) => {
        calls.push(args);
        const outputPath = args.at(-1);
        if (!outputPath) throw new Error("missing output path");
        await mkdir(workDir, { recursive: true });
        await writeFile(outputPath, Buffer.from([0xff, 0xd8, calls.length, 0xff, 0xd9]));
        return { exitCode: 0, stderr: "" };
      },
    });

    expect(frames).toHaveLength(5);
    expect(frames.map((frame) => frame.atSeconds)).toEqual([0, 2, 4, 6, 7.96]);
    expect(frames.every((frame) => frame.mediaType === "image/jpeg" && frame.dataBase64.length > 0)).toBe(true);
    expect(calls.every((args) => args.includes("-frames:v") && args.includes("1"))).toBe(true);
    expect(await Bun.file(workDir).exists()).toBe(false);
  });

  test("falls back to end-relative seeking when the tail seek lands past EOF", async () => {
    // ffmpeg input-seeking (`-ss` before `-i`) past the last decodable frame
    // exits 0 but writes NO output file. The end frame must recover via an
    // end-relative (`-sseof`) fallback instead of failing the whole review.
    const workDir = join(import.meta.dir, `.tmp-video-frame-sampling-${crypto.randomUUID()}`);
    const seenSeeks: string[] = [];

    const frames = await sampleVideoFrames({
      driver: driverReturning(new Uint8Array([1, 2, 3])),
      storageKey: "video/projects/final.mp4",
      durationSeconds: 10,
      workDir,
      runFfmpeg: async (args) => {
        await mkdir(workDir, { recursive: true });
        const outputPath = args.at(-1);
        if (!outputPath) throw new Error("missing output path");
        const isEndFrame = outputPath.endsWith("review-frame-4.jpg");
        const usesEndSeek = args.includes("-sseof");
        seenSeeks.push(usesEndSeek ? "sseof" : "ss");
        // Absolute tail seek yields exit 0 with no file written; the
        // end-relative retry produces a real frame.
        if (isEndFrame && !usesEndSeek) return { exitCode: 0, stderr: "" };
        await writeFile(outputPath, Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]));
        return { exitCode: 0, stderr: "" };
      },
    });

    expect(frames).toHaveLength(5);
    expect(frames.every((frame) => frame.dataBase64.length > 0)).toBe(true);
    // The end frame's absolute attempt ran first, then the `-sseof` fallback.
    expect(seenSeeks).toContain("sseof");
    expect(await Bun.file(workDir).exists()).toBe(false);
  });

  test("surfaces a clear error when an interior frame cannot be extracted", async () => {
    const workDir = join(import.meta.dir, `.tmp-video-frame-sampling-${crypto.randomUUID()}`);
    await expect(
      sampleVideoFrames({
        driver: driverReturning(new Uint8Array([1, 2, 3])),
        storageKey: "video/projects/final.mp4",
        durationSeconds: 8,
        workDir,
        runFfmpeg: async () => ({ exitCode: 1, stderr: "decoder blew up" }),
      }),
    ).rejects.toThrow("Visual review frame 1 could not be extracted: decoder blew up");
    expect(await Bun.file(workDir).exists()).toBe(false);
  });

  test("rejects an empty stored video before invoking ffmpeg", async () => {
    let called = false;
    await expect(
      sampleVideoFrames({
        driver: driverReturning(new Uint8Array()),
        storageKey: "empty.mp4",
        durationSeconds: 4,
        workDir: join(import.meta.dir, `.tmp-video-frame-sampling-${crypto.randomUUID()}`),
        runFfmpeg: async () => {
          called = true;
          return { exitCode: 0, stderr: "" };
        },
      }),
    ).rejects.toThrow("empty");
    expect(called).toBe(false);
  });
});
