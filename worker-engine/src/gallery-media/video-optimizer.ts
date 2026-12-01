import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "@/shared/logger.ts";
import { galleryMediaToolEnv, isAnimatedStill, isWebp } from "./image-optimizer.ts";

const log = createLogger("gallery-media");

/** Trend cards render clips at most ~480 CSS px wide; 960 covers a 2x display. */
export const GALLERY_VIDEO_MAX_WIDTH = 960;
export const GALLERY_VIDEO_PROBE_TIMEOUT_MS = 20_000;
export const GALLERY_VIDEO_TRANSCODE_TIMEOUT_MS = 5 * 60_000;
/** ffmpeg in the worker image (`apk add ffmpeg`). */
export const GALLERY_VIDEO_FFMPEG_BINARY = "ffmpeg";
/** ffprobe ships in the same Alpine `ffmpeg` package. */
const GALLERY_VIDEO_FFPROBE_BINARY = "ffprobe";
/** Largest frame we decode (4K UHD); bigger frames are refused before any decode. */
export const GALLERY_VIDEO_MAX_PIXELS = 3840 * 2160;
/** Longest clip we re-encode; a Trends cover is a short loop. */
const GALLERY_VIDEO_MAX_DURATION_SECONDS = 180;
const GALLERY_VIDEO_MAX_FPS = 120;
/** One optimize job must never take more than two cores from agent turns. */
const GALLERY_VIDEO_FFMPEG_THREADS = 2;

/**
 * Resource bounds before `-i`: decoder and filter threads, and a per-frame pixel
 * ceiling the decoder enforces itself, so a crafted header cannot make one job
 * allocate gigabytes or fan out across every core.
 */
const INPUT_LIMITS = [
  "-filter_threads",
  "1",
  "-threads",
  String(GALLERY_VIDEO_FFMPEG_THREADS),
  "-max_pixels",
  String(GALLERY_VIDEO_MAX_PIXELS),
];
const OUTPUT_THREADS = ["-threads", String(GALLERY_VIDEO_FFMPEG_THREADS)];

/**
 * Clip formats we accept, each pinned to its ffmpeg demuxer so the binary never
 * sniffs the input and picks a playlist-like demuxer (HLS, concat) that could
 * open other files or URLs.
 */
const INPUT_DEMUXER: Readonly<Record<string, string>> = {
  "video/mp4": "mov",
  "video/quicktime": "mov",
  "video/webm": "matroska",
};

/**
 * Exact ffprobe argv. Stream facts come back as JSON, never as human-readable
 * text: `ffmpeg -i` prints uploader-written metadata keys raw, so a key can
 * start a line or inject one and spoof the stream table or the duration.
 * Decoder threads and the per-frame pixel ceiling apply here too (ffprobe has
 * no filter graph, so no `-filter_threads`).
 */
export function galleryVideoProbeArgv(demuxer: string, inputPath: string): string[] {
  return [
    "-hide_banner",
    "-v",
    "error",
    "-threads",
    String(GALLERY_VIDEO_FFMPEG_THREADS),
    "-max_pixels",
    String(GALLERY_VIDEO_MAX_PIXELS),
    "-f",
    demuxer,
    "-show_entries",
    "format=duration:stream=index,codec_type,codec_name,pix_fmt,width,height,avg_frame_rate,r_frame_rate",
    "-of",
    "json",
    "-i",
    inputPath,
  ];
}

/**
 * Exact ffmpeg argv: at most GALLERY_VIDEO_MAX_WIDTH wide, H.264 yuv420p, moov
 * first. Sound is kept as small AAC: a submitted video may be watched with
 * sound on its trend page even though cards play it muted.
 */
export function galleryVideoTranscodeArgv(demuxer: string, inputPath: string, outputPath: string): string[] {
  return [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "error",
    ...INPUT_LIMITS,
    "-f",
    demuxer,
    "-i",
    inputPath,
    ...OUTPUT_THREADS,
    "-c:a",
    "aac",
    "-b:a",
    "96k",
    "-vf",
    `scale='min(${GALLERY_VIDEO_MAX_WIDTH},iw)':-2`,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-b:v",
    "1200k",
    "-maxrate",
    "1500k",
    "-bufsize",
    "2400k",
    "-movflags",
    "+faststart",
    "-f",
    "mp4",
    "-y",
    outputPath,
  ];
}

export interface GalleryVideoStream {
  codec: string;
  pixFmt: string;
  width: number;
  height: number;
  /** Null when the container names no usable rate. */
  fps: number | null;
}

export interface GalleryVideoProbe {
  stream: GalleryVideoStream;
  /** Null when the container states no duration (`N/A` or missing). */
  durationSeconds: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

/** ffprobe rate fraction such as `30000/1001`; `0/0` and other non-positive rates are unknown. */
function parseFrameRate(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = value.match(/^(\d+)\/(\d+)$/);
  if (!match?.[1] || !match[2]) return null;
  const fps = Number(match[1]) / Number(match[2]);
  return Number.isFinite(fps) && fps > 0 ? fps : null;
}

/** `format.duration` in seconds (`"181.000000"`); `N/A`, missing, or malformed is unknown. */
function parseDurationSeconds(format: unknown): number | null {
  if (!isRecord(format) || typeof format.duration !== "string") return null;
  return /^\d+(?:\.\d+)?$/.test(format.duration) ? Number(format.duration) : null;
}

/**
 * The one parse of ffprobe's JSON: the first `codec_type: "video"` stream, with
 * codec, pixel format, and frame size required; rate from `avg_frame_rate`,
 * else `r_frame_rate`. Null for malformed JSON or no usable video stream.
 */
export function parseGalleryVideoProbe(json: string): GalleryVideoProbe | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.streams)) return null;
  const video: unknown = parsed.streams.find((stream) => isRecord(stream) && stream.codec_type === "video");
  if (!isRecord(video)) return null;
  const width = positiveInteger(video.width);
  const height = positiveInteger(video.height);
  if (typeof video.codec_name !== "string" || typeof video.pix_fmt !== "string" || !width || !height) return null;
  return {
    stream: {
      codec: video.codec_name.toLowerCase(),
      pixFmt: video.pix_fmt.toLowerCase(),
      width,
      height,
      fps: parseFrameRate(video.avg_frame_rate) ?? parseFrameRate(video.r_frame_rate),
    },
    durationSeconds: parseDurationSeconds(parsed.format),
  };
}

/**
 * Probe gate: a clip over 4K, 180 s, or 120 fps is never decoded. An unknown
 * duration (a browser-recorded WebM often has none) still runs, bounded by the
 * 100 MB upload cap and the transcode timeout.
 */
export function exceedsGalleryVideoLimits(stream: GalleryVideoStream, durationSeconds: number | null): boolean {
  return (
    stream.width * stream.height > GALLERY_VIDEO_MAX_PIXELS ||
    (durationSeconds !== null && durationSeconds > GALLERY_VIDEO_MAX_DURATION_SECONDS) ||
    (stream.fps !== null && stream.fps > GALLERY_VIDEO_MAX_FPS)
  );
}

/** `nice -n 10` when the image has it (busybox does), so ffmpeg yields the CPU to agent turns. */
export function galleryVideoCommand(binary: string, argv: string[], nice: string | null): string[] {
  return nice ? [nice, "-n", "10", binary, ...argv] : [binary, ...argv];
}

/** Top-level ISO-BMFF box walk: true only when `moov` precedes `mdat`, so playback can start before the download ends. */
export function isFastStartMp4(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  while (offset + 8 <= bytes.byteLength) {
    let size = view.getUint32(offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    if (type === "moov") return true;
    if (type === "mdat") return false;
    if (size === 1) {
      if (offset + 16 > bytes.byteLength) return false;
      size = Number(view.getBigUint64(offset + 8));
    }
    if (size < 8) return false;
    offset += size;
  }
  return false;
}

/** Plays everywhere (Safari, Chrome, Android WebView) and is already within the card bound. */
export function isOptimizedGalleryVideo(stream: GalleryVideoStream, bytes: Uint8Array, mime: string): boolean {
  return (
    mime !== "video/webm" &&
    stream.codec === "h264" &&
    stream.pixFmt === "yuv420p" &&
    stream.width <= GALLERY_VIDEO_MAX_WIDTH &&
    isFastStartMp4(bytes)
  );
}

export type GalleryVideoTranscodeResult =
  | { kind: "optimized"; bytes: Uint8Array<ArrayBuffer>; reason: "smaller" | "compatibility" }
  | { kind: "kept"; reason: "already_optimized" | "not_smaller" | "exceeds_limits" }
  | { kind: "failed"; reason: string };

async function runMediaTool(binary: string, argv: string[], dir: string, timeoutMs: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const env = galleryMediaToolEnv(process.env, dir);
  const child = Bun.spawn(galleryVideoCommand(binary, argv, Bun.which("nice", { PATH: env.PATH })), {
    cwd: dir,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  // Shutdown aborts an in-flight job instead of waiting out a 5 minute encode.
  const abort = () => child.kill("SIGKILL");
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exitCode, signal: child.signalCode, stdout, stderr };
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

/**
 * Re-encode an already signature-verified clip for card playback. The result is
 * kept when it is smaller, or when the source would not play everywhere
 * (HEVC .mov, VP9 WebM, 4:4:4, moov at the end) — compatibility beats bytes.
 * An already-optimized source is left alone so reruns never re-encode twice.
 */
export async function transcodeGalleryVideo(
  input: Uint8Array,
  mime: string,
  options: { binary?: string; probeTimeoutMs?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<GalleryVideoTranscodeResult> {
  const demuxer = INPUT_DEMUXER[mime];
  if (!demuxer) return { kind: "failed", reason: "unsupported_type" };
  const binary = options.binary ?? GALLERY_VIDEO_FFMPEG_BINARY;
  const dir = await mkdtemp(join(tmpdir(), "gallery-media-"));
  try {
    const inputPath = join(dir, "input");
    const outputPath = join(dir, "output.mp4");
    await writeFile(inputPath, input);
    // A frame over the pixel ceiling makes ffprobe itself fail, so it is never decoded either.
    const probe = await runMediaTool(
      GALLERY_VIDEO_FFPROBE_BINARY,
      galleryVideoProbeArgv(demuxer, inputPath),
      dir,
      options.probeTimeoutMs ?? GALLERY_VIDEO_PROBE_TIMEOUT_MS,
      options.signal,
    );
    const probed = probe.exitCode === 0 ? parseGalleryVideoProbe(probe.stdout) : null;
    if (!probed) return { kind: "failed", reason: options.signal?.aborted ? "aborted" : "no_video_stream" };
    const source = probed.stream;
    if (exceedsGalleryVideoLimits(source, probed.durationSeconds)) return { kind: "kept", reason: "exceeds_limits" };
    if (isOptimizedGalleryVideo(source, input, mime)) return { kind: "kept", reason: "already_optimized" };

    const run = await runMediaTool(
      binary,
      galleryVideoTranscodeArgv(demuxer, inputPath, outputPath),
      dir,
      options.timeoutMs ?? GALLERY_VIDEO_TRANSCODE_TIMEOUT_MS,
      options.signal,
    );
    if (options.signal?.aborted) return { kind: "failed", reason: "aborted" };
    if (run.exitCode !== 0) {
      log.warn("gallery video transcode failed; keeping the original", {
        exit_code: run.exitCode,
        signal: run.signal,
        stderr_tail: run.stderr.slice(-400),
      });
      return { kind: "failed", reason: run.signal ? "timeout" : "transcode_failed" };
    }
    const output = await Bun.file(outputPath).bytes();
    if (!isFastStartMp4(output)) return { kind: "failed", reason: "output_not_faststart" };
    if (output.byteLength < input.byteLength) return { kind: "optimized", bytes: output, reason: "smaller" };
    const compatible = mime !== "video/webm" && source.codec === "h264" && source.pixFmt === "yuv420p";
    if (!compatible || !isFastStartMp4(input)) return { kind: "optimized", bytes: output, reason: "compatibility" };
    return { kind: "kept", reason: "not_smaller" };
  } catch (error) {
    log.warn("gallery video transcode unavailable; keeping the original", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { kind: "failed", reason: "transcode_unavailable" };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A card paints its poster at most ~640 CSS px wide; 1280 covers a 2x display. */
export const GALLERY_VIDEO_POSTER_MAX_WIDTH = 1280;
export const GALLERY_VIDEO_POSTER_QUALITY = 80;
export const GALLERY_VIDEO_POSTER_SEEK_SECONDS = 0.5;
export const GALLERY_VIDEO_POSTER_TIMEOUT_MS = 30_000;

/**
 * Exact ffmpeg argv for one still WebP frame: input seek (skips a black first
 * frame on most clips), demuxer pinned, no audio/subtitle/data streams, at most
 * GALLERY_VIDEO_POSTER_MAX_WIDTH wide.
 */
export function galleryVideoPosterArgv(
  demuxer: string,
  inputPath: string,
  outputPath: string,
  seekSeconds: number,
): string[] {
  return [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "error",
    ...INPUT_LIMITS,
    ...(seekSeconds > 0 ? ["-ss", String(seekSeconds)] : []),
    "-f",
    demuxer,
    "-i",
    inputPath,
    ...OUTPUT_THREADS,
    "-an",
    "-sn",
    "-dn",
    "-frames:v",
    "1",
    "-vf",
    `scale='min(${GALLERY_VIDEO_POSTER_MAX_WIDTH},iw)':-2`,
    "-c:v",
    "libwebp",
    "-quality",
    String(GALLERY_VIDEO_POSTER_QUALITY),
    "-f",
    "webp",
    "-y",
    outputPath,
  ];
}

/**
 * One still WebP poster from a verified clip, so a card paints an image before
 * any video loads. Takes the frame at GALLERY_VIDEO_POSTER_SEEK_SECONDS, or the
 * first frame of a shorter clip: up to two ffmpeg attempts of
 * GALLERY_VIDEO_POSTER_TIMEOUT_MS (30 s) each. Null on any failure: the card
 * simply keeps having no still, exactly as before.
 */
export async function extractGalleryVideoPoster(
  input: Uint8Array,
  mime: string,
  options: { binary?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Uint8Array<ArrayBuffer> | null> {
  const demuxer = INPUT_DEMUXER[mime];
  if (!demuxer) return null;
  const binary = options.binary ?? GALLERY_VIDEO_FFMPEG_BINARY;
  const dir = await mkdtemp(join(tmpdir(), "gallery-media-"));
  try {
    const inputPath = join(dir, "input");
    const outputPath = join(dir, "poster.webp");
    await writeFile(inputPath, input);
    for (const seek of [GALLERY_VIDEO_POSTER_SEEK_SECONDS, 0]) {
      const run = await runMediaTool(
        binary,
        galleryVideoPosterArgv(demuxer, inputPath, outputPath, seek),
        dir,
        options.timeoutMs ?? GALLERY_VIDEO_POSTER_TIMEOUT_MS,
        options.signal,
      );
      if (run.exitCode !== 0) {
        log.warn("gallery video poster extraction failed", {
          exit_code: run.exitCode,
          signal: run.signal,
          stderr_tail: run.stderr.slice(-400),
        });
        return null;
      }
      const file = Bun.file(outputPath);
      // A clip shorter than the seek point yields no frame; retry from the start.
      if (!(await file.exists()) || file.size === 0) continue;
      const output = await file.bytes();
      return isWebp(output) && !isAnimatedStill(output, "image/webp") ? output : null;
    }
    return null;
  } catch (error) {
    log.warn("gallery video poster extraction unavailable", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
