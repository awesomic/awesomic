import { SANDBOX_REMOTION_CHROME_EXECUTABLE } from "@/sandbox/image/manifest.ts";
import { ValidationError } from "@/shared/index.ts";

export const GALLERY_COVER_PROFILE = {
  width: 960,
  height: 540,
  fps: 24,
  frames: 144,
  durationSeconds: 6,
  videoBitrate: "900K",
  maxRate: "1200K",
  bufferSize: "2400K",
  gop: 48,
  x264Preset: "slow",
  pixelFormat: "yuv420p",
  colorSpace: "bt709",
  colorRange: "tv",
  captureHeight: 1620,
  maxCaptureBytes: 12 * 1024 * 1024,
  posterQuality: 80,
  maxVideoBytes: 2 * 1024 * 1024,
  maxPosterBytes: 180 * 1024,
  maxRenderMs: 300_000,
} as const;

/** ffprobe's format_name for a JPEG read from the named poster.jpg output path. */
export const GALLERY_COVER_POSTER_FFPROBE_FORMAT = "image2";

/**
 * Moov-first (faststart) has no Remotion CLI flag: for `--codec=h264` the
 * renderer's stitcher always adds `-movflags faststart` (@remotion/renderer
 * 4.0.484, stitch-frames-to-video.ts). `parseGalleryCoverProbe` then rejects
 * any output whose moov box does not precede mdat, so a regression fails the
 * render instead of shipping a cover that must download fully before playing.
 */
export function galleryCoverRenderArgv(entryFile: string, outputFile: string): string[] {
  return [
    "render",
    entryFile,
    "GalleryCover",
    outputFile,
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
  ];
}

export function galleryCoverPosterArgv(entryFile: string, outputFile: string): string[] {
  return [
    "still",
    entryFile,
    "GalleryCover",
    outputFile,
    "--frame=72",
    "--image-format=jpeg",
    "--jpeg-quality=80",
    "--width=960",
    "--height=540",
    `--browser-executable=${SANDBOX_REMOTION_CHROME_EXECUTABLE}`,
  ];
}

export interface GalleryCoverProbeReceipt {
  container: string;
  videoCodec: string;
  width: number;
  height: number;
  fps: number;
  frameCount: number;
  durationSeconds: number;
  pixelFormat: string;
  colorSpace: string;
  colorRange: string;
  videoStreamCount: number;
  nonVideoStreamCount: number;
  audioStreams: number;
  posterCodec: string;
  posterContainer: string;
  posterStreamCount: number;
  posterDecoded: boolean;
  videoBytes: number;
  posterBytes: number;
  renderDurationMs: number;
  moovOffset: number;
  mdatOffset: number;
  decodedFrames: readonly [boolean, boolean, boolean];
}

/** Strict post-render boundary. ffprobe/frame decoders are adapters; this owns acceptance. */
export function parseGalleryCoverProbe(raw: unknown): GalleryCoverProbeReceipt {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError("Invalid gallery cover probe");
  const p = raw as Partial<GalleryCoverProbeReceipt>;
  const frames = p.decodedFrames;
  if (
    p.container !== "mp4" ||
    p.videoCodec !== "h264" ||
    p.width !== GALLERY_COVER_PROFILE.width ||
    p.height !== GALLERY_COVER_PROFILE.height ||
    p.fps !== GALLERY_COVER_PROFILE.fps ||
    p.frameCount !== GALLERY_COVER_PROFILE.frames ||
    typeof p.durationSeconds !== "number" ||
    p.durationSeconds < 5.9 ||
    p.durationSeconds > 6.1 ||
    p.pixelFormat !== GALLERY_COVER_PROFILE.pixelFormat ||
    p.colorSpace !== GALLERY_COVER_PROFILE.colorSpace ||
    p.colorRange !== GALLERY_COVER_PROFILE.colorRange ||
    p.videoStreamCount !== 1 ||
    p.nonVideoStreamCount !== 0 ||
    p.audioStreams !== 0 ||
    p.posterCodec !== "mjpeg" ||
    p.posterContainer !== GALLERY_COVER_POSTER_FFPROBE_FORMAT ||
    p.posterStreamCount !== 1 ||
    p.posterDecoded !== true ||
    !boundedPositive(p.videoBytes, GALLERY_COVER_PROFILE.maxVideoBytes) ||
    !boundedPositive(p.posterBytes, GALLERY_COVER_PROFILE.maxPosterBytes) ||
    !boundedPositive(p.renderDurationMs, GALLERY_COVER_PROFILE.maxRenderMs) ||
    !Number.isInteger(p.moovOffset) ||
    !Number.isInteger(p.mdatOffset) ||
    (p.moovOffset as number) < 0 ||
    (p.moovOffset as number) >= (p.mdatOffset as number) ||
    !Array.isArray(frames) ||
    frames.length !== 3 ||
    frames.some((decoded) => decoded !== true)
  ) {
    throw new ValidationError("Invalid gallery cover probe");
  }
  return p as GalleryCoverProbeReceipt;
}

function boundedPositive(value: unknown, max: number): value is number {
  return Number.isInteger(value) && (value as number) > 0 && (value as number) <= max;
}
