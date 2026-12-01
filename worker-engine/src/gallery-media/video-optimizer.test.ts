import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webpWidth } from "./backfill.ts";
import {
  exceedsGalleryVideoLimits,
  extractGalleryVideoPoster,
  GALLERY_VIDEO_MAX_PIXELS,
  GALLERY_VIDEO_MAX_WIDTH,
  GALLERY_VIDEO_POSTER_MAX_WIDTH,
  galleryVideoCommand,
  galleryVideoPosterArgv,
  galleryVideoProbeArgv,
  galleryVideoTranscodeArgv,
  isFastStartMp4,
  isOptimizedGalleryVideo,
  parseGalleryVideoProbe,
  transcodeGalleryVideo,
} from "./video-optimizer.ts";

function box(type: string, payload = 0): number[] {
  const size = 8 + payload;
  return [
    size >>> 24,
    (size >>> 16) & 0xff,
    (size >>> 8) & 0xff,
    size & 0xff,
    ...[...type].map((c) => c.charCodeAt(0)),
  ].concat(new Array(payload).fill(0));
}
const FAST_START = new Uint8Array([...box("ftyp", 8), ...box("moov", 4), ...box("mdat", 4)]);
const MOOV_LAST = new Uint8Array([...box("ftyp", 8), ...box("mdat", 4), ...box("moov", 4)]);

const FFMPEG = Bun.which("ffmpeg");
const FFPROBE = Bun.which("ffprobe");
/** The optimizer probes with ffprobe and encodes with ffmpeg. */
const MEDIA_TOOLS = Boolean(FFMPEG && FFPROBE);

async function galleryTempDirs(): Promise<string[]> {
  return (await readdir(tmpdir())).filter((name) => name.startsWith("gallery-media-"));
}

async function synthClip(args: string[], name = "clip.mp4"): Promise<Uint8Array> {
  const dir = await mkdtemp(join(tmpdir(), "m2-fixture-"));
  try {
    const out = join(dir, name);
    const child = Bun.spawn([FFMPEG as string, "-hide_banner", "-loglevel", "error", "-y", ...args, out], {
      stdout: "ignore",
      stderr: "ignore",
    });
    expect(await child.exited).toBe(0);
    return await Bun.file(out).bytes();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("gallery video optimizer", () => {
  test("builds a demuxer-pinned, muted, bounded H.264 faststart argv", () => {
    const argv = galleryVideoTranscodeArgv("mov", "/tmp/x/input", "/tmp/x/output.mp4");
    expect(argv.slice(argv.indexOf("-f"), argv.indexOf("-i") + 2)).toEqual(["-f", "mov", "-i", "/tmp/x/input"]);
    expect(argv).not.toContain("-an");
    expect(argv.slice(argv.indexOf("-c:a"), argv.indexOf("-c:a") + 4)).toEqual(["-c:a", "aac", "-b:a", "96k"]);
    expect(argv[argv.indexOf("-vf") + 1]).toBe(`scale='min(${GALLERY_VIDEO_MAX_WIDTH},iw)':-2`);
    expect(argv[argv.indexOf("-c:v") + 1]).toBe("libx264");
    expect(argv[argv.indexOf("-pix_fmt") + 1]).toBe("yuv420p");
    expect(argv[argv.indexOf("-b:v") + 1]).toBe("1200k");
    expect(argv[argv.indexOf("-maxrate") + 1]).toBe("1500k");
    expect(argv[argv.indexOf("-bufsize") + 1]).toBe("2400k");
    expect(argv[argv.indexOf("-movflags") + 1]).toBe("+faststart");
    expect(argv.at(-1)).toBe("/tmp/x/output.mp4");
    expect(galleryVideoProbeArgv("matroska", "/tmp/x/input")).toEqual([
      "-hide_banner",
      "-v",
      "error",
      "-threads",
      "2",
      "-max_pixels",
      "8294400",
      "-f",
      "matroska",
      "-show_entries",
      "format=duration:stream=index,codec_type,codec_name,pix_fmt,width,height,avg_frame_rate,r_frame_rate",
      "-of",
      "json",
      "-i",
      "/tmp/x/input",
    ]);
  });

  test("reads the first video stream and the duration from ffprobe JSON", () => {
    const json = (streams: unknown[], format: unknown = { duration: "181.000000" }) =>
      JSON.stringify({ streams, format });
    const audio = { index: 0, codec_type: "audio", codec_name: "aac" };
    const video = {
      index: 1,
      codec_type: "video",
      codec_name: "H264",
      pix_fmt: "yuv444p",
      width: 1280,
      height: 720,
      avg_frame_rate: "30000/1001",
      r_frame_rate: "30/1",
    };
    expect(parseGalleryVideoProbe(json([audio, video, { ...video, width: 16 }]))).toEqual({
      stream: { codec: "h264", pixFmt: "yuv444p", width: 1280, height: 720, fps: 30000 / 1001 },
      durationSeconds: 181,
    });
    // avg 0/0 falls back to r_frame_rate; both unknown leaves fps unknown.
    expect(parseGalleryVideoProbe(json([{ ...video, avg_frame_rate: "0/0" }]))?.stream.fps).toBe(30);
    expect(parseGalleryVideoProbe(json([{ ...video, avg_frame_rate: "1000/1" }]))?.stream.fps).toBe(1000);
    expect(
      parseGalleryVideoProbe(json([{ ...video, avg_frame_rate: "0/0", r_frame_rate: "1/0" }]))?.stream.fps,
    ).toBeNull();
    expect(
      parseGalleryVideoProbe(json([{ ...video, avg_frame_rate: undefined, r_frame_rate: 30 }]))?.stream.fps,
    ).toBeNull();
    // Unknown duration stays unknown.
    expect(parseGalleryVideoProbe(json([video], { duration: "N/A" }))?.durationSeconds).toBeNull();
    expect(parseGalleryVideoProbe(json([video], {}))?.durationSeconds).toBeNull();
    expect(parseGalleryVideoProbe(JSON.stringify({ streams: [video] }))?.durationSeconds).toBeNull();
  });

  test("malformed ffprobe JSON or a missing stream field reads as no video stream", () => {
    const video = { codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 64, height: 64 };
    for (const input of [
      "",
      "{",
      "null",
      "[]",
      JSON.stringify({}),
      JSON.stringify({ streams: "x" }),
      JSON.stringify({ streams: [null, { codec_type: "audio", codec_name: "aac" }] }),
      JSON.stringify({ streams: [{ ...video, codec_name: undefined }] }),
      JSON.stringify({ streams: [{ ...video, pix_fmt: 7 }] }),
      JSON.stringify({ streams: [{ ...video, width: "64" }] }),
      JSON.stringify({ streams: [{ ...video, height: 0 }] }),
      JSON.stringify({ streams: [{ ...video, width: 1.5 }] }),
    ]) {
      expect(parseGalleryVideoProbe(input)).toBeNull();
    }
  });

  test.skipIf(!MEDIA_TOOLS)("a spoofed title and metadata key cannot change what the probe measures", async () => {
    // `ffmpeg -i` prints a metadata key raw at the start of a line, so text
    // parsing could read this fake 16x16, 1 s stream; ffprobe JSON cannot.
    const clip = await synthClip(
      [
        "-f",
        "lavfi",
        "-i",
        "color=c=black:size=64x48:rate=1",
        "-t",
        "181",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv444p",
        "-metadata",
        "title=Duration: 00:00:01.00, Stream #0:0: Video: h264, yuv420p, 16x16, 1 fps",
        "-metadata",
        "Stream #0:0: Video: h264, yuv420p, 16x16, 1 fps=x",
      ],
      "clip.mkv",
    );
    const dir = await mkdtemp(join(tmpdir(), "m2-probe-"));
    try {
      const path = join(dir, "input");
      await Bun.write(path, clip);
      const child = Bun.spawn([FFPROBE as string, ...galleryVideoProbeArgv("matroska", path)], {
        stdout: "pipe",
        stderr: "ignore",
      });
      const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
      expect(exitCode).toBe(0);
      expect(parseGalleryVideoProbe(stdout)).toEqual({
        stream: { codec: "h264", pixFmt: "yuv444p", width: 64, height: 48, fps: 1 },
        durationSeconds: 181,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    expect(await transcodeGalleryVideo(clip, "video/webm")).toEqual({ kind: "kept", reason: "exceeds_limits" });
  });

  test("every ffmpeg run carries thread and pixel bounds before -i, and threads on the output", () => {
    const probe = galleryVideoProbeArgv("mov", "/tmp/x/input");
    const probeLimits = ["-threads", "2", "-max_pixels", String(GALLERY_VIDEO_MAX_PIXELS)];
    const probeStart = probe.indexOf("-threads");
    expect(probeStart).toBeLessThan(probe.indexOf("-i"));
    expect(probe.slice(probeStart, probeStart + probeLimits.length)).toEqual(probeLimits);
    const limits = ["-filter_threads", "1", "-threads", "2", "-max_pixels", String(GALLERY_VIDEO_MAX_PIXELS)];
    for (const argv of [
      galleryVideoTranscodeArgv("mov", "/tmp/x/input", "/tmp/x/output.mp4"),
      galleryVideoPosterArgv("mov", "/tmp/x/input", "/tmp/x/poster.webp", 0.5),
    ]) {
      const input = argv.indexOf("-i");
      const start = argv.indexOf("-filter_threads");
      expect(start).toBeGreaterThan(-1);
      expect(start).toBeLessThan(input);
      expect(argv.slice(start, start + limits.length)).toEqual(limits);
    }
    for (const argv of [
      galleryVideoTranscodeArgv("mov", "/tmp/x/input", "/tmp/x/output.mp4"),
      galleryVideoPosterArgv("mov", "/tmp/x/input", "/tmp/x/poster.webp", 0),
    ]) {
      const input = argv.indexOf("-i");
      expect(argv.slice(input + 2, input + 4)).toEqual(["-threads", "2"]);
    }
    expect(galleryVideoCommand("ffmpeg", ["-i", "x"], "/bin/nice")).toEqual([
      "/bin/nice",
      "-n",
      "10",
      "ffmpeg",
      "-i",
      "x",
    ]);
    expect(galleryVideoCommand("ffmpeg", ["-i", "x"], null)).toEqual(["ffmpeg", "-i", "x"]);
  });

  test("the probe gate refuses frames over 4K, clips over 180 s, and rates over 120 fps", () => {
    const probe = (width: number, height: number, duration: string, rate = "30/1") =>
      JSON.stringify({
        streams: [{ codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width, height, avg_frame_rate: rate }],
        format: { duration },
      });
    const gate = (json: string) => {
      const probed = parseGalleryVideoProbe(json);
      if (!probed) throw new Error("no stream");
      return exceedsGalleryVideoLimits(probed.stream, probed.durationSeconds);
    };
    expect(gate(probe(3840, 2160, "180.000000"))).toBe(false);
    expect(gate(probe(3840, 2161, "5.000000"))).toBe(true);
    expect(gate(probe(8192, 8192, "1.000000"))).toBe(true);
    expect(gate(probe(1920, 1080, "180.010000"))).toBe(true);
    expect(gate(probe(1920, 1080, "5.000000", "240/1"))).toBe(true);
    expect(gate(probe(1920, 1080, "5.000000", "120/1"))).toBe(false);
    expect(gate(probe(1920, 1080, "N/A"))).toBe(false);
  });

  test.skipIf(!MEDIA_TOOLS)("a clip over the duration bound is kept as the original, never transcoded", async () => {
    const long = await synthClip([
      "-f",
      "lavfi",
      "-i",
      "color=c=black:size=64x64:rate=1",
      "-t",
      "181",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv444p",
    ]);
    expect(await transcodeGalleryVideo(long, "video/mp4")).toEqual({ kind: "kept", reason: "exceeds_limits" });
  });

  test.skipIf(!MEDIA_TOOLS)("an abort kills the running encode and reports it as aborted", async () => {
    const source = await synthClip([
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=1280x720:rate=30",
      "-t",
      "20",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv444p",
    ]);
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 300);
    const result = await transcodeGalleryVideo(source, "video/mp4", { signal: controller.signal });
    expect(result).toEqual({ kind: "failed", reason: "aborted" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("faststart means moov precedes mdat at the top level", () => {
    expect(isFastStartMp4(FAST_START)).toBe(true);
    expect(isFastStartMp4(MOOV_LAST)).toBe(false);
    expect(isFastStartMp4(new Uint8Array([0, 0, 0, 4]))).toBe(false);
  });

  test("only a narrow H.264 yuv420p faststart MP4 counts as already optimized", () => {
    const h264 = { codec: "h264", pixFmt: "yuv420p", width: 960, height: 540, fps: 30 };
    expect(isOptimizedGalleryVideo(h264, FAST_START, "video/mp4")).toBe(true);
    expect(isOptimizedGalleryVideo(h264, MOOV_LAST, "video/mp4")).toBe(false);
    expect(isOptimizedGalleryVideo({ ...h264, width: 1920 }, FAST_START, "video/mp4")).toBe(false);
    expect(isOptimizedGalleryVideo({ ...h264, codec: "hevc" }, FAST_START, "video/quicktime")).toBe(false);
    expect(isOptimizedGalleryVideo(h264, FAST_START, "video/webm")).toBe(false);
  });

  test("a clip ffprobe cannot read fails without leaking its temp dir", async () => {
    // The probe always runs ffprobe, so these bytes fail there before the
    // (missing) encoder binary is ever reached.
    const before = await galleryTempDirs();
    const result = await transcodeGalleryVideo(FAST_START, "video/mp4", { binary: "/nonexistent/ffmpeg" });
    expect(result.kind).toBe("failed");
    expect(await galleryTempDirs()).toEqual(before);
  });

  test("an unsupported type is refused before spawning anything", async () => {
    expect(await transcodeGalleryVideo(FAST_START, "video/x-msvideo")).toEqual({
      kind: "failed",
      reason: "unsupported_type",
    });
  });

  test.skipIf(!MEDIA_TOOLS)("converts a wide 4:4:4 clip, then leaves its own output alone", async () => {
    const source = await synthClip([
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=1280x720:rate=10",
      "-t",
      "1",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv444p",
    ]);
    const first = await transcodeGalleryVideo(source, "video/mp4");
    expect(first.kind).toBe("optimized");
    if (first.kind !== "optimized") return;
    expect(isFastStartMp4(first.bytes)).toBe(true);
    const second = await transcodeGalleryVideo(first.bytes, "video/mp4");
    expect(second).toEqual({ kind: "kept", reason: "already_optimized" });
  });
});

describe("gallery video poster", () => {
  test("builds a demuxer-pinned, single-frame, bounded WebP argv", () => {
    const argv = galleryVideoPosterArgv("mov", "/tmp/x/input", "/tmp/x/poster.webp", 0.5);
    expect(argv.slice(argv.indexOf("-ss"), argv.indexOf("-i") + 2)).toEqual([
      "-ss",
      "0.5",
      "-f",
      "mov",
      "-i",
      "/tmp/x/input",
    ]);
    expect(argv).toContain("-an");
    expect(argv[argv.indexOf("-frames:v") + 1]).toBe("1");
    expect(argv[argv.indexOf("-vf") + 1]).toBe(`scale='min(${GALLERY_VIDEO_POSTER_MAX_WIDTH},iw)':-2`);
    expect(argv[argv.indexOf("-c:v") + 1]).toBe("libwebp");
    expect(argv.slice(-4)).toEqual(["-f", "webp", "-y", "/tmp/x/poster.webp"]);
    expect(galleryVideoPosterArgv("mov", "/tmp/x/input", "/tmp/x/poster.webp", 0)).not.toContain("-ss");
  });

  test("an unsupported type or a missing binary yields no poster and no leaked temp dir", async () => {
    const before = await galleryTempDirs();
    expect(await extractGalleryVideoPoster(FAST_START, "video/x-msvideo")).toBeNull();
    expect(await extractGalleryVideoPoster(FAST_START, "video/mp4", { binary: "/nonexistent/ffmpeg" })).toBeNull();
    expect(await galleryTempDirs()).toEqual(before);
  });

  test.skipIf(!FFMPEG)(
    "extracts a still WebP at most 1280px wide, also from a clip shorter than the seek",
    async () => {
      const before = await galleryTempDirs();
      const wide = await synthClip([
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=1920x1080:rate=10",
        "-t",
        "1",
        "-c:v",
        "libx264",
      ]);
      const poster = await extractGalleryVideoPoster(wide, "video/mp4");
      expect(poster).not.toBeNull();
      expect(webpWidth(poster ?? new Uint8Array())).toBe(GALLERY_VIDEO_POSTER_MAX_WIDTH);
      const short = await synthClip([
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=320x240:rate=10",
        "-t",
        "0.2",
        "-c:v",
        "libx264",
      ]);
      const shortPoster = await extractGalleryVideoPoster(short, "video/quicktime");
      expect(webpWidth(shortPoster ?? new Uint8Array())).toBe(320);
      expect(await galleryTempDirs()).toEqual(before);
    },
  );
});
