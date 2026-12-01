/**
 * Fits the inline (base64 data URI) images of one provider media request into
 * MAX_INLINE_IMAGE_REQUEST_BYTES before anything is sent.
 *
 * The image models read a reference at a few megapixels at most, while a phone
 * photo or a 4K generated PNG inlines at 10+ MB, so two or three of them pass
 * what one request may carry (Google AI Studio's 20,000,000-byte body). Studio
 * makes smaller copies itself, in memory, instead of handing the agent a
 * shell recipe: the files on disk are never touched, and a request that
 * already fits is sent byte for byte. ffmpeg is baked into the Vercel Sandbox
 * image and the worker image; without it, or when even the smallest copies do
 * not fit, the caller's existing size check refuses the request as before.
 *
 * The same copies carry an AVIF reference, which the image models refuse, in a
 * format every one of them reads: see resolveSendableImageReference.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { createPinnedPublicFetch } from "../../agent/pinned-public-fetch.ts";
import {
  detectImageType,
  InvalidImageReferenceError,
  inlineImageRequestBytes,
  MAX_INLINE_IMAGE_REQUEST_BYTES,
  MAX_LOCAL_IMAGE_REFERENCE_BYTES,
  parseDataImageUri,
  type ResolvedImageReference,
  type ResolveProviderImageReferenceOptions,
  redactImageReferenceForLog,
  resolveProviderImageReference,
} from "./local-image-resolver.ts";
import { info, warn } from "./log-helpers.ts";

/**
 * Longest edges tried, in order, largest image first, stopping as soon as the
 * request fits. `null` re-encodes at full size (a PNG photo is a fraction of
 * its size as a high-quality JPEG). 2048 px is still at least
 * what an image model reads from a reference; the smaller rungs exist so three
 * incompressible transparent PNGs still fit.
 */
const MAX_EDGES = [null, 3072, 2048, 1536, 1024] as const;

/**
 * Formats ffmpeg re-encodes, each pinned to its demuxer so the binary never
 * sniffs the input. GIF (usually an animation) is counted but sent unchanged.
 * An animated PNG, WebP or AVIF is sent as a still of its first frame: the
 * alternative is refusing the request. AVIF is ISO BMFF, whose demuxer seeks
 * (a file that stores its pixels before its header does not decode from a
 * pipe), so it is read from a private temporary file. A tiled or overlaid AVIF
 * is never decoded: see avifComposesItems.
 */
const INPUT_DEMUXER = {
  "image/jpeg": "jpeg_pipe",
  "image/png": "png_pipe",
  "image/webp": "webp_pipe",
  "image/avif": "mov",
} as const;

/** The input formats ffmpeg reads from a seekable file rather than stdin. */
const SEEKABLE_INPUT_MIMES: ReadonlySet<ReencodableImageMime> = new Set(["image/avif"]);

export type ReencodableImageMime = keyof typeof INPUT_DEMUXER;

/** JPEG quality on ffmpeg's 2-31 scale, lower is better; 2 matches the copy the agent used to be told to make. */
const JPEG_QUALITY = "2";
const REENCODE_TIMEOUT_MS = 30_000;
/** Largest frame decoded (a 100 MP photo); a larger header is refused before decode. */
const MAX_DECODE_PIXELS = 100_000_000;

export type InlineImageReencoder = (
  bytes: Uint8Array,
  mime: ReencodableImageMime,
  maxEdge: number | null,
  keepAlpha: boolean,
) => Promise<Uint8Array | null>;

/**
 * Returns the references in the same order, with the largest inline images
 * replaced by smaller copies until the request fits. Every copy is made from
 * the original bytes, so quality is lost at most once. The result can still be
 * over budget (no ffmpeg, GIF, undecodable input); the caller's size check
 * decides what happens then.
 */
export async function fitInlineImagesToRequest(
  references: readonly ResolvedImageReference[],
  reencode: InlineImageReencoder = reencodeImageWithFfmpeg,
): Promise<ResolvedImageReference[]> {
  const fitted = references.map((ref) => ({ ...ref }));
  const originalBytes = inlineImageRequestBytes(fitted);
  if (originalBytes <= MAX_INLINE_IMAGE_REQUEST_BYTES) return fitted;

  const order = references.map((ref, index) => ({ index, size: ref.url.length })).sort((a, b) => b.size - a.size);
  // Decoded on first use, so a request that fits after one copy decodes one image.
  const sources = new Map<number, ReencodableSource | null>();
  let reencoded = 0;
  for (const maxEdge of MAX_EDGES) {
    for (const { index } of order) {
      if (inlineImageRequestBytes(fitted) <= MAX_INLINE_IMAGE_REQUEST_BYTES) break;
      const current = fitted[index];
      if (!sources.has(index)) sources.set(index, reencodableSource(references[index]?.url ?? ""));
      const source = sources.get(index);
      if (!source || !current) continue;
      // A full-size PNG copy of a transparent PNG is no smaller; only scaled copies help.
      if (maxEdge === null && source.keepAlpha) continue;
      const candidate = await copyAsDataUri(source, maxEdge, reencode);
      if (!candidate || candidate.length >= current.url.length) continue;
      current.url = candidate;
      reencoded += 1;
    }
    if (inlineImageRequestBytes(fitted) <= MAX_INLINE_IMAGE_REQUEST_BYTES) break;
  }
  info("inline images fitted to one request", {
    images: references.length,
    reencoded,
    original_bytes: originalBytes,
    fitted_bytes: inlineImageRequestBytes(fitted),
    fits: inlineImageRequestBytes(fitted) <= MAX_INLINE_IMAGE_REQUEST_BYTES,
  });
  return fitted;
}

/**
 * One bounded ffmpeg run: the first frame, EXIF orientation applied, scaled to
 * fit `maxEdge` (never up), as JPEG or, when the source may be transparent,
 * PNG. Returns null when ffmpeg is missing, refuses the input, or times out.
 */
export async function reencodeImageWithFfmpeg(
  bytes: Uint8Array,
  mime: ReencodableImageMime,
  maxEdge: number | null,
  keepAlpha: boolean,
  binary = "ffmpeg",
): Promise<Uint8Array | null> {
  if (!SEEKABLE_INPUT_MIMES.has(mime)) return runReencode(binary, bytes, "pipe:0", mime, maxEdge, keepAlpha);
  if (avifComposesItems(bytes)) {
    warn("inline image re-encode refused: AVIF composed from tiles or overlays", { mime });
    return null;
  }
  let dir: string | undefined;
  try {
    dir = await mkdtemp(join(tmpdir(), "studio-image-copy-"));
    const input = join(dir, "source");
    await writeFile(input, bytes, { mode: 0o600 });
    return await runReencode(binary, undefined, input, mime, maxEdge, keepAlpha);
  } catch (err) {
    warn("inline image re-encode unavailable", { mime, error: err instanceof Error ? err.message : String(err) });
    return null;
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

async function runReencode(
  binary: string,
  stdin: Uint8Array | undefined,
  input: string,
  mime: ReencodableImageMime,
  maxEdge: number | null,
  keepAlpha: boolean,
): Promise<Uint8Array | null> {
  const argv = [binary, ...buildReencodeArgs(mime, maxEdge, keepAlpha, input)];
  try {
    const child = Bun.spawn(argv, {
      // Only the binary's lookup path; never the caller's secrets.
      env: { PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin" },
      stdin: stdin ?? "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: REENCODE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).arrayBuffer(),
      new Response(child.stderr).text(),
    ]);
    if (exitCode === 0 && stdout.byteLength > 0) return new Uint8Array(stdout);
    warn("inline image re-encode failed", {
      mime,
      max_edge: maxEdge,
      exit_code: exitCode,
      stderr: stderr.slice(0, 300),
    });
    return null;
  } catch (err) {
    warn("inline image re-encode unavailable", { mime, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/**
 * ffmpeg arguments for one copy: the first frame read from `input` (stdin, or
 * a file for a format whose demuxer seeks) with the demuxer of the sniffed
 * format, scaled to fit `maxEdge` (never up), written to stdout as a
 * high-quality JPEG or, when transparency must survive, an RGBA PNG. ffmpeg
 * reads an AVIF's alpha plane as a second stream, so it is merged back in.
 */
export function buildReencodeArgs(
  mime: ReencodableImageMime,
  maxEdge: number | null,
  keepAlpha: boolean,
  input = "pipe:0",
): string[] {
  const scale =
    maxEdge === null
      ? []
      : [`scale=w='min(${maxEdge},iw)':h='min(${maxEdge},ih)':force_original_aspect_ratio=decrease`];
  const filter =
    mime === "image/avif" && keepAlpha
      ? ["-filter_complex", ["[0:v:0][0:v:1]alphamerge", ...scale].join(",")]
      : scale.length > 0
        ? ["-vf", scale.join(",")]
        : [];
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-threads",
    "1",
    "-max_pixels",
    String(MAX_DECODE_PIXELS),
    "-f",
    INPUT_DEMUXER[mime],
    "-i",
    input,
    "-frames:v",
    "1",
    ...filter,
    ...(keepAlpha ? ["-c:v", "png", "-pix_fmt", "rgba"] : ["-c:v", "mjpeg", "-q:v", JPEG_QUALITY]),
    "-f",
    "image2pipe",
    "pipe:1",
  ];
}

/**
 * Fits a Video Studio job's frames and references into one request (the stored
 * assets are untouched), or refuses with the facts a person reads on the job.
 * `undefined` slots stay `undefined`, so callers can destructure positions.
 */
export async function fitMediaJobImagesToRequest(
  urls: ReadonlyArray<string | undefined>,
  reencode: InlineImageReencoder = reencodeImageWithFfmpeg,
): Promise<Array<string | undefined>> {
  const fitted = await fitInlineImagesToRequest(
    urls.map((url, index) => ({ input: `image ${index + 1}`, url: url ?? "" })),
    reencode,
  );
  const total = inlineImageRequestBytes(fitted);
  if (total > MAX_INLINE_IMAGE_REQUEST_BYTES) {
    throw new Error(
      `The connected images add up to ${(total / 1_000_000).toFixed(1)} MB once encoded for upload, even as smaller copies; one generation request carries at most ${(MAX_INLINE_IMAGE_REQUEST_BYTES / 1_000_000).toFixed(1)} MB. Connect smaller images.`,
    );
  }
  return fitted.map((ref, index) => (urls[index] === undefined ? undefined : ref.url));
}

export interface SendableImageReferenceDeps {
  reencode?: InlineImageReencoder;
  /** Downloads an HTTPS AVIF reference; the pinned public fetch unless a test injects one. */
  fetch?: FetchLike;
}

/**
 * Resolves one reference as resolveProviderImageReference does, then makes
 * sure the image model can read it. OpenAI refuses AVIF however it arrives
 * ("unsupported mimetype ('image/avif')") and Google AI Studio refuses an AVIF
 * URL, so an AVIF image is sent as a full-size copy: PNG with its alpha plane
 * when it is transparent, high-quality JPEG otherwise, the formats the request
 * fit already makes. A workspace file or data URI is sniffed by its bytes. An
 * HTTPS URL is otherwise fetched by the provider, so Studio downloads only one
 * whose path ends in `.avif`, through the pinned public fetch. When the
 * download fails, the file is no AVIF, or ffmpeg cannot convert it, the
 * reference is sent as resolved, as before this conversion existed: a model
 * that reads AVIF (Google takes an AVIF data URI) still gets it.
 */
export async function resolveSendableImageReference(
  input: string,
  options: ResolveProviderImageReferenceOptions,
  deps: SendableImageReferenceDeps = {},
): Promise<string> {
  const url = await resolveProviderImageReference(input, options);
  const bytes = await avifBytes(url, deps.fetch);
  if (!bytes) return url;
  // A data URI is checked against requirePng by its declared type only; an AVIF mask is never a PNG.
  if (options.requirePng) throw new InvalidImageReferenceError(options.field, "mask_must_be_png");
  const reencode = deps.reencode ?? reencodeImageWithFfmpeg;
  const keepAlpha = mayHaveAlpha(bytes, "image/avif");
  const copy =
    (await copyAsDataUri({ bytes, mime: "image/avif", keepAlpha }, null, reencode)) ??
    // An alpha plane ffmpeg cannot pair with the picture still leaves the picture.
    (keepAlpha ? await copyAsDataUri({ bytes, mime: "image/avif", keepAlpha: false }, null, reencode) : null);
  if (copy) return copy;
  warn("AVIF reference could not be converted; sending it as it is", { reference: redactImageReferenceForLog(url) });
  return url;
}

/** Base64 characters decoded to sniff a data URI: 96 bytes, an `ftyp` box with a long brand list. */
const SNIFF_BASE64_CHARS = 128;

/** The bytes of an AVIF reference, or null for any other reference. */
async function avifBytes(url: string, fetchImpl: FetchLike | undefined): Promise<Uint8Array | null> {
  const dataUri = parseDataImageUri(url);
  if (dataUri) {
    // The leading `ftyp` box is enough to sniff the format; only an AVIF is decoded in full.
    const head = Buffer.from(dataUri.base64.slice(0, SNIFF_BASE64_CHARS), "base64");
    if (detectImageType(head)?.mime !== "image/avif") return null;
    return Buffer.from(dataUri.base64, "base64");
  }
  if (!url.startsWith("https:") || !new URL(url).pathname.toLowerCase().endsWith(".avif")) return null;
  try {
    const fetchAvif = fetchImpl ?? createPinnedPublicFetch({ maxBodyBytes: MAX_LOCAL_IMAGE_REFERENCE_BYTES });
    const response = await fetchAvif(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    return detectImageType(bytes)?.mime === "image/avif" ? bytes : null;
  } catch (err) {
    warn("AVIF reference download failed; sending the URL", {
      reference: redactImageReferenceForLog(url),
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

interface ReencodableSource {
  bytes: Uint8Array;
  mime: ReencodableImageMime;
  keepAlpha: boolean;
}

/** One copy of `source` as a data URI in the format it promises, or null when ffmpeg produced none. */
async function copyAsDataUri(
  source: ReencodableSource,
  maxEdge: number | null,
  reencode: InlineImageReencoder,
): Promise<string | null> {
  const outputMime = source.keepAlpha ? "image/png" : "image/jpeg";
  const output = await reencode(source.bytes, source.mime, maxEdge, source.keepAlpha);
  if (!output) return null;
  const outputBytes = Buffer.from(output.buffer, output.byteOffset, output.byteLength);
  if (detectImageType(outputBytes)?.mime !== outputMime) return null;
  return `data:${outputMime};base64,${outputBytes.toString("base64")}`;
}

/** The decoded image behind a data URI, or null when it is sent as it is (an HTTPS URL, GIF). */
function reencodableSource(url: string): ReencodableSource | null {
  const dataUri = parseDataImageUri(url);
  if (!dataUri) return null;
  const bytes = Buffer.from(dataUri.base64, "base64");
  const mime = detectImageType(bytes)?.mime;
  if (!mime || !(mime in INPUT_DEMUXER)) return null;
  const reencodable = mime as ReencodableImageMime;
  return { bytes, mime: reencodable, keepAlpha: mayHaveAlpha(bytes, reencodable) };
}

/**
 * Whether the image may carry transparency, read from its header: a PNG colour
 * type with alpha or a tRNS chunk, a WebP VP8X alpha flag or VP8L alpha bit,
 * or an AVIF alpha auxiliary image. Such an image stays PNG so a copy never
 * flattens it.
 */
export function mayHaveAlpha(bytes: Uint8Array, mime: ReencodableImageMime): boolean {
  if (mime === "image/png") return pngMayHaveAlpha(bytes);
  if (mime === "image/avif") {
    return avifMetaBox(bytes).includes(AVIF_ALPHA_AUXC);
  }
  if (mime === "image/webp") {
    const chunk = Buffer.from(bytes.subarray(12, 16)).toString("ascii");
    if (chunk === "VP8X") return ((bytes[20] ?? 0) & 0x10) !== 0;
    if (chunk === "VP8L") return ((bytes[24] ?? 0) & 0x10) !== 0;
  }
  return false;
}

/**
 * The `auxC` property that marks an AVIF item as an alpha plane (AV1 Image File
 * Format §4: type, version and flags, then the alpha URN), searched for in
 * the `meta` box.
 */
const AVIF_ALPHA_AUXC = Buffer.concat([
  Buffer.from("auxC"),
  Buffer.alloc(4),
  Buffer.from("urn:mpeg:mpegB:cicp:systems:auxiliary:alpha"),
]);

/**
 * The top-level `meta` box, where every item and property of an AVIF lives;
 * empty when there is none. Searching only it keeps compressed pixel data,
 * which may hold any four bytes, out of the property scans. The box may sit
 * after the pixel data (`mdat`), so the top-level boxes are walked by size.
 */
function avifMetaBox(bytes: Uint8Array): Buffer {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = 0; offset + 8 <= view.length; ) {
    let size = view.readUInt32BE(offset);
    let header = 8;
    if (size === 1 && offset + 16 <= view.length) {
      size = Number(view.readBigUInt64BE(offset + 8));
      header = 16;
    } else if (size === 0) {
      size = view.length - offset;
    }
    if (size < header) break;
    if (view.toString("ascii", offset + 4, offset + 8) === "meta") {
      return view.subarray(offset, Math.min(offset + size, view.length));
    }
    offset += size;
  }
  return Buffer.alloc(0);
}

/**
 * The box tags that let ffmpeg compose one picture from several items. In
 * ffmpeg n8.1 (`libavformat/mov.c`) a `grid` or `iovl` canvas exists only
 * when `mov_read_iref` meets a `dimg` reference, matched by its literal tag;
 * the `infe` entries that name the item type are read whatever their own tag
 * says, so they cannot be the key. `cmov` is a zlib-compressed movie header
 * whose boxes, a `dimg` among them, ffmpeg parses after inflating it. Re-check
 * this list whenever the ffmpeg build in the worker or Vercel Sandbox image
 * changes.
 */
const COMPOSING_BOX_TAGS = ["dimg", "cmov"] as const;

/**
 * Whether ffmpeg could compose this file's picture from other items: a `grid`
 * of tiles or an `iovl` overlay. ffmpeg sizes that canvas from the tiles'
 * declared sizes or the overlay's own offsets (`read_image_grid`,
 * `read_image_iovl`), and `-max_pixels` bounds each tile only, so a few
 * kilobytes can make it allocate gigabytes. Such a file is never decoded and is
 * sent as it was resolved. The whole file is searched, because ffmpeg reads
 * these boxes wherever they sit; a match inside pixel data only leaves that
 * file unconverted.
 */
function avifComposesItems(bytes: Uint8Array): boolean {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return COMPOSING_BOX_TAGS.some((tag) => view.includes(tag));
}

const PNG_SIGNATURE_BYTES = 8;
const PNG_COLOR_TYPE_OFFSET = 25;
/** PNG colour types 4 (grey + alpha) and 6 (RGB + alpha). */
const PNG_ALPHA_COLOR_TYPES: ReadonlySet<number> = new Set([4, 6]);

function pngMayHaveAlpha(bytes: Uint8Array): boolean {
  if (PNG_ALPHA_COLOR_TYPES.has(bytes[PNG_COLOR_TYPE_OFFSET] ?? -1)) return true;
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // tRNS must precede the first IDAT, so the walk stops there.
  for (let offset = PNG_SIGNATURE_BYTES; offset + 8 <= view.length; ) {
    const type = view.toString("ascii", offset + 4, offset + 8);
    if (type === "tRNS") return true;
    if (type === "IDAT" || type === "IEND") return false;
    offset += 12 + view.readUInt32BE(offset);
  }
  return false;
}
