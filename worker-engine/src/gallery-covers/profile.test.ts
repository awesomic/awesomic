import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SANDBOX_REMOTION_CHROME_EXECUTABLE } from "@/sandbox/image/manifest.ts";
import {
  GALLERY_COVER_PROFILE,
  galleryCoverPosterArgv,
  galleryCoverRenderArgv,
  parseGalleryCoverProbe,
} from "./profile.ts";

const validProbe = {
  container: "mp4",
  videoCodec: "h264",
  width: 960,
  height: 540,
  fps: 24,
  frameCount: 144,
  durationSeconds: 6,
  pixelFormat: "yuv420p",
  colorSpace: "bt709",
  colorRange: "tv",
  videoStreamCount: 1,
  nonVideoStreamCount: 0,
  audioStreams: 0,
  posterCodec: "mjpeg",
  posterContainer: "image2",
  posterStreamCount: 1,
  posterDecoded: true,
  videoBytes: 700_000,
  posterBytes: 80_000,
  renderDurationMs: 80_000,
  moovOffset: 24,
  mdatOffset: 512,
  decodedFrames: [true, true, true] as const,
};

describe("gallery cover profile", () => {
  test("pins the bounded tall frozen-artifact capture", () => {
    expect(GALLERY_COVER_PROFILE.captureHeight).toBe(1620);
    expect(GALLERY_COVER_PROFILE.maxCaptureBytes).toBe(12 * 1024 * 1024);
  });

  test("pins the single exact H.264 bitrate profile without CRF or alternate renditions", () => {
    const argv = galleryCoverRenderArgv("/repo/gallery-cover.tsx", "/tmp/cover.mp4");
    expect(argv).toEqual([
      "render",
      "/repo/gallery-cover.tsx",
      "GalleryCover",
      "/tmp/cover.mp4",
      "--codec=h264",
      "--width=960",
      "--height=540",
      "--fps=24",
      "--frames=0-143",
      "--video-bitrate=900K",
      "--max-rate=1200K",
      "--buffer-size=2400K",
      "--gop=48",
      "--x264-preset=slow",
      "--pixel-format=yuv420p",
      "--color-space=bt709",
      "--muted",
      "--concurrency=1",
      `--browser-executable=${SANDBOX_REMOTION_CHROME_EXECUTABLE}`,
    ]);
    expect(argv.join(" ")).not.toContain("crf");
    expect(GALLERY_COVER_PROFILE.frames).toBe(144);
  });

  test("pins the exact JPEG poster profile", () => {
    expect(galleryCoverPosterArgv("entry.tsx", "poster.jpg")).toEqual([
      "still",
      "entry.tsx",
      "GalleryCover",
      "poster.jpg",
      "--frame=72",
      "--image-format=jpeg",
      "--jpeg-quality=80",
      "--width=960",
      "--height=540",
      `--browser-executable=${SANDBOX_REMOTION_CHROME_EXECUTABLE}`,
    ]);
  });

  test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
    "converts full-range input into a genuinely limited-range yuv420p encode",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "gallery-cover-video-probe-"));
      const fullRangePath = join(root, "full-range.mp4");
      const outputPath = join(root, "limited-range.mp4");
      try {
        const generated = Bun.spawnSync([
          "ffmpeg",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "testsrc=size=320x180:rate=24",
          "-frames:v",
          "24",
          "-an",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuvj420p",
          "-y",
          fullRangePath,
        ]);
        expect(generated.exitCode).toBe(0);
        const encoded = Bun.spawnSync([
          "ffmpeg",
          "-v",
          "error",
          "-i",
          fullRangePath,
          "-an",
          "-c:v",
          "libx264",
          "-colorspace:v",
          GALLERY_COVER_PROFILE.colorSpace,
          "-color_primaries:v",
          GALLERY_COVER_PROFILE.colorSpace,
          "-color_trc:v",
          GALLERY_COVER_PROFILE.colorSpace,
          "-color_range",
          GALLERY_COVER_PROFILE.colorRange,
          "-vf",
          "zscale=matrix=709:matrixin=709:range=limited",
          "-pix_fmt",
          GALLERY_COVER_PROFILE.pixelFormat,
          "-b:v",
          GALLERY_COVER_PROFILE.videoBitrate,
          "-maxrate",
          GALLERY_COVER_PROFILE.maxRate,
          "-bufsize",
          GALLERY_COVER_PROFILE.bufferSize,
          "-g",
          String(GALLERY_COVER_PROFILE.gop),
          "-preset",
          GALLERY_COVER_PROFILE.x264Preset,
          "-movflags",
          "+faststart",
          "-y",
          outputPath,
        ]);
        expect(encoded.exitCode).toBe(0);
        const probe = (path: string) => {
          const result = Bun.spawnSync([
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "stream=pix_fmt,color_range,color_space",
            "-of",
            "json",
            path,
          ]);
          expect(result.exitCode).toBe(0);
          return JSON.parse(result.stdout.toString()) as {
            streams?: Array<{ pix_fmt?: string; color_range?: string; color_space?: string }>;
          };
        };
        expect(probe(fullRangePath)).toMatchObject({ streams: [{ pix_fmt: "yuvj420p", color_range: "pc" }] });
        const finalReceipt = probe(outputPath);
        expect(finalReceipt).toMatchObject({
          streams: [{ pix_fmt: "yuv420p", color_range: "tv", color_space: "bt709" }],
        });
        expect(finalReceipt.streams?.[0]?.pix_fmt).not.toBe("yuvj420p");
        expect(
          parseGalleryCoverProbe({
            ...validProbe,
            pixelFormat: finalReceipt.streams?.[0]?.pix_fmt,
            colorSpace: finalReceipt.streams?.[0]?.color_space,
            colorRange: finalReceipt.streams?.[0]?.color_range,
          }),
        ).toMatchObject({ pixelFormat: "yuv420p", colorSpace: "bt709", colorRange: "tv" });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
    "accepts the real ffprobe receipt for a generated named JPEG",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "gallery-cover-jpeg-probe-"));
      const posterPath = join(root, "poster.jpg");
      try {
        const generated = Bun.spawnSync([
          "ffmpeg",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=c=black:s=960x540",
          "-frames:v",
          "1",
          "-y",
          posterPath,
        ]);
        expect(generated.exitCode).toBe(0);
        const probed = Bun.spawnSync([
          "ffprobe",
          "-v",
          "error",
          "-show_entries",
          "stream=codec_type,codec_name,width,height:format=format_name",
          "-of",
          "json",
          posterPath,
        ]);
        expect(probed.exitCode).toBe(0);
        const receipt = JSON.parse(probed.stdout.toString()) as {
          streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number }>;
          format?: { format_name?: string };
        };
        expect(receipt).toMatchObject({
          streams: [{ codec_type: "video", codec_name: "mjpeg", width: 960, height: 540 }],
          format: { format_name: "image2" },
        });
        expect(
          parseGalleryCoverProbe({
            ...validProbe,
            posterCodec: receipt.streams?.[0]?.codec_name,
            posterContainer: receipt.format?.format_name,
            posterStreamCount: receipt.streams?.length,
          }),
        ).toMatchObject({ posterCodec: "mjpeg", posterContainer: "image2", posterStreamCount: 1 });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("rejects a cover whose moov box is missing or written after mdat", () => {
    for (const patch of [
      { moovOffset: 600, mdatOffset: 24 },
      { moovOffset: -1, mdatOffset: 24 },
      { moovOffset: 24, mdatOffset: -1 },
      { moovOffset: 512, mdatOffset: 512 },
    ]) {
      expect(() => parseGalleryCoverProbe({ ...validProbe, ...patch })).toThrow("Invalid gallery cover probe");
    }
  });

  test("accepts only fully probed faststart media and hard caps", () => {
    expect(parseGalleryCoverProbe(validProbe)).toEqual(validProbe);
    for (const patch of [
      { videoCodec: "vp9" },
      { videoStreamCount: 2 },
      { nonVideoStreamCount: 1 },
      { frameCount: 143 },
      { audioStreams: 1 },
      { durationSeconds: 6.2 },
      { pixelFormat: "yuv444p" },
      { pixelFormat: "yuvj420p", colorRange: "pc" },
      { colorSpace: "smpte170m" },
      { colorRange: "pc" },
      { moovOffset: 600 },
      { videoBytes: 2 * 1024 * 1024 + 1 },
      { posterBytes: 180 * 1024 + 1 },
      { renderDurationMs: 300_001 },
      { posterCodec: "png" },
      { posterContainer: "jpeg_pipe" },
      { posterStreamCount: 2 },
      { posterDecoded: false },
      { decodedFrames: [true, false, true] },
    ])
      expect(() => parseGalleryCoverProbe({ ...validProbe, ...patch })).toThrow("Invalid gallery cover probe");
  });
});
