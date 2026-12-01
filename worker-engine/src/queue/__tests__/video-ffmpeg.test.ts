/**
 * Pure-logic tests for the FFmpeg command builder used by the video
 * export job. No FFmpeg binary, no DB — these only assert the argv shape.
 */

import { describe, expect, test } from "bun:test";
import { aspectToResolution, buildConcatArgs, buildNormalizeArgs, parseFfmpegDuration } from "../video-ffmpeg.ts";

describe("aspectToResolution", () => {
  test("maps the supported aspect ratios", () => {
    expect(aspectToResolution("9:16")).toEqual({ width: 1080, height: 1920 });
    expect(aspectToResolution("16:9")).toEqual({ width: 1920, height: 1080 });
    expect(aspectToResolution("1:1")).toEqual({ width: 1080, height: 1080 });
    // 4:5 (Instagram Feed) must resolve, not silently fall back to 9:16 —
    // AspectRatioSchema + migration 085 accept it.
    expect(aspectToResolution("4:5")).toEqual({ width: 1080, height: 1350 });
  });

  test("falls back to 9:16 for an unknown ratio", () => {
    expect(aspectToResolution("weird")).toEqual({ width: 1080, height: 1920 });
  });
});

describe("buildNormalizeArgs", () => {
  test("scales + pads to the target resolution and pins fps/codec", () => {
    const args = buildNormalizeArgs("/in/clip.mp4", "/out/clip.mp4", { width: 1080, height: 1920 });
    expect(args[0]).toBe("-y");
    expect(args).toContain("/in/clip.mp4");
    expect(args[args.length - 1]).toBe("/out/clip.mp4");
    const vf = args[args.indexOf("-vf") + 1];
    expect(vf).toContain("scale=1080:1920");
    expect(vf).toContain("pad=1080:1920");
    expect(args).toContain("libx264");
    expect(args).toContain("-r");
  });
});

describe("buildConcatArgs", () => {
  test("references the concat list file and re-encodes a uniform output", () => {
    const args = buildConcatArgs("/tmp/list.txt", "/out/final.mp4");
    expect(args).toContain("concat");
    expect(args).toContain("/tmp/list.txt");
    expect(args[args.length - 1]).toBe("/out/final.mp4");
    expect(args).toContain("libx264");
  });
});

describe("parseFfmpegDuration", () => {
  test("parses the Duration line from `ffmpeg -i` stderr into seconds", () => {
    expect(parseFfmpegDuration("  Duration: 00:00:05.20, start: 0.000000, bitrate: 1200 kb/s")).toBe(5.2);
    expect(parseFfmpegDuration("Duration: 00:01:30.00,")).toBe(90);
    expect(parseFfmpegDuration("Duration: 01:00:00.00,")).toBe(3600);
  });

  test("returns null when there is no parseable Duration", () => {
    expect(parseFfmpegDuration("")).toBeNull();
    expect(parseFfmpegDuration("Duration: N/A, start: 0.000000")).toBeNull();
    expect(parseFfmpegDuration("Input #0, mov, from 'clip.mp4':")).toBeNull();
  });
});
