import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("gallery-media");

/**
 * Trend cards render at most ~640 CSS px (1280 device px on a 2x display), but
 * the same still is the poster on the trend page, so 1920 keeps it sharp there.
 * The decode limits below (48MP area, no disk, one thread) are unchanged.
 */
export const GALLERY_IMAGE_MAX_WIDTH = 1920;
export const GALLERY_IMAGE_WEBP_QUALITY = 80;
export const GALLERY_IMAGE_CONVERT_TIMEOUT_MS = 20_000;
/** ImageMagick 7 in the worker image (`apk add imagemagick`). */
export const GALLERY_IMAGE_CONVERT_BINARY = "magick";

/**
 * Still formats we re-encode, each pinned to its ImageMagick coder so the
 * binary never sniffs the input and picks a script-like coder (MVG, SVG, MSL).
 * GIF is deliberately absent: animation would be flattened to one frame.
 */
const INPUT_CODER: Readonly<Record<string, string>> = {
  "image/jpeg": "jpeg",
  "image/png": "png",
  "image/webp": "webp",
};

/** Only the binary's lookup path and a private temp dir; never the worker's secrets. */
export function galleryMediaToolEnv(source: NodeJS.ProcessEnv, tempDir: string): Record<string, string> {
  return {
    PATH: source.PATH || "/usr/local/bin:/usr/bin:/bin",
    MAGICK_TMPDIR: tempDir,
    TMPDIR: tempDir,
  };
}

/**
 * Exact ImageMagick argv: bounded resources, first frame only, orientation baked
 * in, metadata stripped. `disk 0` forbids the pixel cache from spilling to disk,
 * and `area` stays inside `memory`, so an oversized image (a tiny deflated
 * 16k x 16k PNG decodes to gigabytes) fails fast and the original is kept
 * instead of filling the worker's temp disk.
 */
export function galleryWebpArgv(coder: string, inputPath: string, outputPath: string): string[] {
  return [
    "-limit",
    "memory",
    "256MiB",
    "-limit",
    "map",
    "256MiB",
    "-limit",
    "disk",
    "0",
    "-limit",
    "thread",
    "1",
    "-limit",
    "time",
    "15",
    "-limit",
    "width",
    "16KP",
    "-limit",
    "height",
    "16KP",
    "-limit",
    "area",
    "48MP",
    `${coder}:${inputPath}[0]`,
    "-auto-orient",
    "-resize",
    `${GALLERY_IMAGE_MAX_WIDTH}x>`,
    "-strip",
    "-quality",
    String(GALLERY_IMAGE_WEBP_QUALITY),
    `webp:${outputPath}`,
  ];
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

/** Animated PNG (acTL before the first IDAT) or animated WebP (VP8X animation flag). */
export function isAnimatedStill(bytes: Uint8Array, mime: string): boolean {
  if (mime === "image/webp") {
    return ascii(bytes, 12, 4) === "VP8X" && bytes.length > 20 && ((bytes[20] ?? 0) & 0x02) !== 0;
  }
  if (mime === "image/png") {
    let offset = 8;
    while (offset + 8 <= bytes.length) {
      const length =
        (((bytes[offset] ?? 0) << 24) |
          ((bytes[offset + 1] ?? 0) << 16) |
          ((bytes[offset + 2] ?? 0) << 8) |
          (bytes[offset + 3] ?? 0)) >>>
        0;
      const type = ascii(bytes, offset + 4, 4);
      if (type === "acTL") return true;
      if (type === "IDAT") return false;
      offset += 12 + length;
    }
  }
  return false;
}

export function isWebp(bytes: Uint8Array): boolean {
  return bytes.length > 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP";
}

/**
 * Re-encode an already size- and signature-verified still to WebP, at most
 * GALLERY_IMAGE_MAX_WIDTH wide. Returns null to keep the original: GIFs and
 * animated stills, a missing/failed/timed-out binary, or a result that is not a
 * smaller WebP. Keeping the original is safe because it is exactly the bytes
 * served before this optimization existed.
 */
export async function convertGalleryImageToWebp(
  input: Uint8Array,
  mime: string,
  options: { binary?: string; timeoutMs?: number; waitForSlot?: boolean } = {},
): Promise<Uint8Array<ArrayBuffer> | null> {
  const attempt = await tryConvertGalleryImageToWebp(input, mime, options);
  return attempt.ran ? attempt.webp : null;
}

/**
 * The same conversion, also saying whether it ran. `ran: false` means every
 * encoder slot was busy, so the upload path queues the still for the background
 * optimizer; a conversion that ran and kept the original is final.
 */
export async function tryConvertGalleryImageToWebp(
  input: Uint8Array,
  mime: string,
  options: { binary?: string; timeoutMs?: number; waitForSlot?: boolean } = {},
): Promise<{ ran: false } | { ran: true; webp: Uint8Array<ArrayBuffer> | null }> {
  const coder = INPUT_CODER[mime];
  if (!coder || isAnimatedStill(input, mime)) return { ran: true, webp: null };
  // Uploads re-encode inside the request, so a burst must not stack ImageMagick
  // processes on one worker: when every slot is busy, keep the original. The
  // background optimizer waits for a slot instead, so a busy moment never
  // leaves an upload unoptimized for good.
  if (!(await acquireSlot(options.waitForSlot === true))) return { ran: false };
  try {
    return { ran: true, webp: await convertWithinSlot(input, coder, options) };
  } finally {
    activeConversions -= 1;
    slotWaiters.shift()?.();
  }
}

/** Per-worker ceiling on concurrent ImageMagick re-encodes. */
export const GALLERY_IMAGE_MAX_CONCURRENT_CONVERSIONS = 2;
let activeConversions = 0;
const slotWaiters: Array<() => void> = [];

async function acquireSlot(wait: boolean): Promise<boolean> {
  while (activeConversions >= GALLERY_IMAGE_MAX_CONCURRENT_CONVERSIONS) {
    if (!wait) return false;
    await new Promise<void>((resolve) => slotWaiters.push(resolve));
  }
  activeConversions += 1;
  return true;
}

async function convertWithinSlot(
  input: Uint8Array,
  coder: string,
  options: { binary?: string; timeoutMs?: number },
): Promise<Uint8Array<ArrayBuffer> | null> {
  const dir = await mkdtemp(join(tmpdir(), "gallery-media-"));
  try {
    const inputPath = join(dir, "input");
    const outputPath = join(dir, "output.webp");
    await writeFile(inputPath, input);
    const child = Bun.spawn(
      [options.binary ?? GALLERY_IMAGE_CONVERT_BINARY, ...galleryWebpArgv(coder, inputPath, outputPath)],
      {
        cwd: dir,
        env: galleryMediaToolEnv(process.env, dir),
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
        timeout: options.timeoutMs ?? GALLERY_IMAGE_CONVERT_TIMEOUT_MS,
        killSignal: "SIGKILL",
      },
    );
    const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (exitCode !== 0) {
      log.warn("gallery image conversion failed; keeping the original", {
        exit_code: exitCode,
        signal: child.signalCode,
        stderr_tail: stderr.slice(-400),
      });
      return null;
    }
    const output = await Bun.file(outputPath).bytes();
    if (!isWebp(output) || output.byteLength >= input.byteLength) return null;
    return output;
  } catch (error) {
    log.warn("gallery image conversion unavailable; keeping the original", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
