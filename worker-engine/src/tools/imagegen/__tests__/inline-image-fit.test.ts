import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { createPinnedPublicFetch } from "../../../agent/pinned-public-fetch.ts";
import {
  buildReencodeArgs,
  fitInlineImagesToRequest,
  fitMediaJobImagesToRequest,
  type InlineImageReencoder,
  mayHaveAlpha,
  reencodeImageWithFfmpeg,
  resolveSendableImageReference,
} from "../inline-image-fit.ts";
import {
  detectImageType,
  InvalidImageReferenceError,
  inlineImageRequestBytes,
  MAX_INLINE_IMAGE_REQUEST_BYTES,
  MAX_LOCAL_IMAGE_REFERENCE_BYTES,
  type ResolvedImageReference,
} from "../local-image-resolver.ts";

const FFMPEG = Bun.which("ffmpeg");
/** An ffmpeg that can write AVIF fixtures; the worker and Vercel Sandbox builds both decode AV1. */
const AV1_ENCODER = FFMPEG
  ? ["libaom-av1", "libsvtav1"].find((name) =>
      Bun.spawnSync([FFMPEG, "-hide_banner", "-encoders"], { stdout: "pipe" }).stdout.toString().includes(` ${name} `),
    )
  : undefined;

const JPEG_MAGIC = [0xff, 0xd8, 0xff, 0xe0];
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** A PNG header whose IHDR declares `colorType`, optionally followed by a tRNS chunk. */
function pngHeader(colorType: number, withTrns = false): number[] {
  const ihdr = [0, 0, 0, 13, ...Buffer.from("IHDR"), 0, 0, 0, 1, 0, 0, 0, 1, 8, colorType, 0, 0, 0, 0, 0, 0, 0];
  const trns = withTrns ? [0, 0, 0, 1, ...Buffer.from("tRNS"), 0, 0, 0, 0, 0] : [];
  const idat = [0, 0, 0, 0, ...Buffer.from("IDAT"), 0, 0, 0, 0];
  return [...PNG_MAGIC, ...ihdr, ...trns, ...idat];
}

interface AvifFixture {
  alpha?: boolean;
  /**
   * The primary item is composed from others: a `grid` of tiles or an `iovl`
   * overlay, named in an `infe` of this version (under `infeTag`, which ffmpeg
   * never checks) and wired to its tile by a `dimg` reference.
   */
  composed?: { type: "grid" | "iovl"; infeVersion: 2 | 3; infeTag?: string };
  /** The `meta` box sits inside another box rather than at the top level. */
  nestedMeta?: boolean;
  /** A zlib-compressed movie header (`cmov`), whose boxes ffmpeg reads after inflating it. */
  compressedHeader?: boolean;
  /** `mif1` as major brand, `avif` only as a compatible brand. */
  mif1Major?: boolean;
  /** Pixel data stored before `meta`, holding bytes that read as box names. */
  mdatFirst?: boolean;
}

/** The leading boxes of an AVIF still: `ftyp` with the `avif` brand, then `meta` with the boxes asked for. */
function avifHeader(fixture: AvifFixture = {}): Uint8Array {
  const u32 = (value: number) => [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
  const brands = fixture.mif1Major ? ["mif1", "avif", "miaf"] : ["avif", "mif1", "miaf"];
  const compatible = brands.flatMap((brand) => [...Buffer.from(brand)]);
  const ftyp = [
    ...u32(16 + compatible.length),
    ...Buffer.from("ftyp"),
    ...Buffer.from(brands[0] as string),
    0,
    0,
    0,
    0,
  ];
  const composed = fixture.composed;
  const itemId = composed?.infeVersion === 3 ? [0, 0, 0, 1] : [0, 1];
  const infe = composed
    ? [
        ...u32(19 + itemId.length),
        ...Buffer.from(composed.infeTag ?? "infe"),
        composed.infeVersion,
        0,
        0,
        0,
        ...itemId,
        0,
        0,
        ...Buffer.from(composed.type),
        0,
      ]
    : [];
  const auxC = fixture.alpha
    ? [...Buffer.from("auxC"), 0, 0, 0, 0, ...Buffer.from("urn:mpeg:mpegB:cicp:systems:auxiliary:alpha"), 0]
    : [];
  // iref v0 with one `dimg` reference: item 1 is derived from item 2.
  const iref = composed
    ? [...u32(26), ...Buffer.from("iref"), 0, 0, 0, 0, ...u32(14), ...Buffer.from("dimg"), 0, 1, 0, 1, 0, 2]
    : [];
  const metaBody = [0, 0, 0, 0, ...infe, ...iref, ...auxC];
  const topMeta = [...u32(8 + metaBody.length), ...Buffer.from("meta"), ...metaBody];
  const meta = fixture.nestedMeta ? [...u32(8 + topMeta.length), ...Buffer.from("moov"), ...topMeta] : topMeta;
  // Pixel bytes that happen to spell box names.
  const noise = [...Buffer.from("ispe"), 0, 0, 0, 0, ...u32(40_000), ...u32(40_000), ...Buffer.from("auxC")];
  const mdat = fixture.mdatFirst ? [...u32(8 + noise.length), ...Buffer.from("mdat"), ...noise] : [];
  const cmov = fixture.compressedHeader ? [...u32(12), ...Buffer.from("cmov"), 0, 0, 0, 0] : [];
  return new Uint8Array([...ftyp, ...compatible, ...mdat, ...meta, ...cmov]);
}

function webpHeader(chunk: "VP8 " | "VP8L" | "VP8X", flags: number[]): Uint8Array {
  return new Uint8Array([
    ...Buffer.from("RIFF"),
    0,
    0,
    0,
    0,
    ...Buffer.from("WEBP"),
    ...Buffer.from(chunk),
    10,
    0,
    0,
    0,
    ...flags,
  ]);
}

/** A reference whose data URI decodes to `rawBytes` bytes that sniff as `magic`. */
function inline(input: string, mime: string, magic: readonly number[], rawBytes: number): ResolvedImageReference {
  const bytes = Buffer.alloc(rawBytes, 0x41);
  bytes.set(magic, 0);
  return { input, url: `data:${mime};base64,${bytes.toString("base64")}` };
}

/** Stand-in for ffmpeg: a JPEG/PNG of a fixed size per max edge, recording each call. */
function fakeReencoder(sizeByEdge: Partial<Record<string, number>>) {
  const calls: Array<{ inputBytes: number; mime: string; maxEdge: number | null; keepAlpha: boolean }> = [];
  const reencode: InlineImageReencoder = async (bytes, mime, maxEdge, keepAlpha) => {
    calls.push({ inputBytes: bytes.length, mime, maxEdge, keepAlpha });
    const size = sizeByEdge[String(maxEdge)];
    if (size === undefined) return null;
    const out = Buffer.alloc(size, 0x42);
    out.set(keepAlpha ? PNG_MAGIC : JPEG_MAGIC, 0);
    return out;
  };
  return { calls, reencode };
}

function ffmpegStill(filter: string, codec: string[]): Uint8Array {
  const result = Bun.spawnSync(
    [
      FFMPEG as string,
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      filter,
      "-frames:v",
      "1",
      ...codec,
      "-f",
      "image2pipe",
      "pipe:1",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  return new Uint8Array(result.stdout);
}

function ffprobeSize(bytes: Uint8Array): string {
  const result = Bun.spawnSync(
    [FFMPEG as string, "-hide_banner", "-f", "image2pipe", "-i", "pipe:0", "-f", "null", "-"],
    { stdin: bytes, stdout: "pipe", stderr: "pipe" },
  );
  return /, (\d+x\d+)/.exec(result.stderr.toString())?.[1] ?? "";
}

describe("fitInlineImagesToRequest", () => {
  test("three generated deliverables that each pass the per-file cap are made to fit one request", async () => {
    // Prod 2026-11-03: references that each passed the 14 MB file cap added up to
    // 22.1 MB once encoded, and the agent was told to shrink them by hand.
    const refs = [
      inline("deliverables/hero.png", "image/png", pngHeader(2), 6_000_000),
      inline("deliverables/hero-dark.png", "image/png", pngHeader(2), 5_500_000),
      inline("deliverables/logo.png", "image/png", pngHeader(6), 5_100_000),
    ];
    expect(inlineImageRequestBytes(refs)).toBeGreaterThan(22_000_000);
    const { calls, reencode } = fakeReencoder({ null: 1_500_000 });

    const fitted = await fitInlineImagesToRequest(refs, reencode);

    expect(inlineImageRequestBytes(fitted)).toBeLessThanOrEqual(MAX_INLINE_IMAGE_REQUEST_BYTES);
    // Largest first, full size first, and it stops once the request fits.
    expect(calls).toEqual([{ inputBytes: 6_000_000, mime: "image/png", maxEdge: null, keepAlpha: false }]);
    expect(fitted.map((ref) => ref.input)).toEqual(refs.map((ref) => ref.input));
    expect(fitted[0]?.url).toStartWith("data:image/jpeg;base64,");
    expect(fitted[1]).toEqual(refs[1] as ResolvedImageReference);
    expect(fitted[2]).toEqual(refs[2] as ResolvedImageReference);
  });

  test("a request already within the budget is sent byte for byte, with no re-encode", async () => {
    const refs = [
      inline("a.png", "image/png", pngHeader(2), 4_000_000),
      { input: "u", url: "https://cdn.example.com/b.png" },
    ];
    const { calls, reencode } = fakeReencoder({ null: 10 });

    expect(await fitInlineImagesToRequest(refs, reencode)).toEqual(refs);
    expect(calls).toEqual([]);
  });

  test("steps down the edge ladder, every copy made from the original bytes", async () => {
    const refs = [
      inline("a.jpg", "image/jpeg", JPEG_MAGIC, 10_000_000),
      inline("b.jpg", "image/jpeg", JPEG_MAGIC, 9_000_000),
    ];
    const { calls, reencode } = fakeReencoder({ null: 9_500_000, 3072: 8_000_000, 2048: 3_000_000 });

    const fitted = await fitInlineImagesToRequest(refs, reencode);

    expect(calls.map((call) => [call.maxEdge, call.inputBytes])).toEqual([
      [null, 10_000_000],
      [null, 9_000_000],
      [3072, 10_000_000],
      [3072, 9_000_000],
      [2048, 10_000_000],
    ]);
    expect(inlineImageRequestBytes(fitted)).toBeLessThanOrEqual(MAX_INLINE_IMAGE_REQUEST_BYTES);
  });

  test("keeps transparency: a PNG that may be transparent is copied as PNG, never flattened to JPEG", async () => {
    const refs = [inline("logo.png", "image/png", pngHeader(6), 15_000_000)];
    refs.push(inline("sticker.png", "image/png", pngHeader(3, true), 1_000_000));
    const { calls, reencode } = fakeReencoder({ null: 14_000_000, 3072: 2_000_000 });

    const [fitted] = await fitInlineImagesToRequest(refs, reencode);

    // No full-size copy: a PNG re-encoded as PNG at the same size is no smaller.
    expect(calls[0]).toEqual({ inputBytes: 15_000_000, mime: "image/png", maxEdge: 3072, keepAlpha: true });
    expect(fitted?.url).toStartWith("data:image/png;base64,");
  });

  test("leaves HTTPS references and GIFs as they are and counts only inline bytes", async () => {
    const refs = [
      { input: "url", url: "https://cdn.example.com/huge.png" },
      inline("anim.gif", "image/gif", [...Buffer.from("GIF89a")], 3_000_000),
      inline("photo.jpg", "image/jpeg", JPEG_MAGIC, 12_000_000),
    ];
    const { calls, reencode } = fakeReencoder({ null: 500_000 });

    const fitted = await fitInlineImagesToRequest(refs, reencode);

    expect(fitted[0]).toEqual(refs[0] as ResolvedImageReference);
    expect(fitted[1]).toEqual(refs[1] as ResolvedImageReference);
    expect(calls.map((call) => call.mime)).toEqual(["image/jpeg"]);
  });

  test("an oversized AVIF data URI is re-encoded like the other formats, read from a file", async () => {
    const refs = [inline("frame.avif", "image/avif", [...avifHeader()], 15_000_000)];
    const { calls, reencode } = fakeReencoder({ null: 1_000_000 });

    const [fitted] = await fitInlineImagesToRequest(refs, reencode);

    expect(calls.map((call) => [call.mime, call.maxEdge, call.keepAlpha])).toEqual([["image/avif", null, false]]);
    expect(fitted?.url).toStartWith("data:image/jpeg;base64,");
  });

  test("returns the request unchanged when nothing can be re-encoded, for the caller's check to refuse", async () => {
    // ffmpeg missing, or the decode refused: every re-encode yields null.
    const refs = [
      inline("a.jpg", "image/jpeg", JPEG_MAGIC, 8_000_000),
      inline("b.jpg", "image/jpeg", JPEG_MAGIC, 8_000_000),
    ];

    const fitted = await fitInlineImagesToRequest(refs, async () => null);

    expect(fitted).toEqual(refs);
    expect(inlineImageRequestBytes(fitted)).toBeGreaterThan(MAX_INLINE_IMAGE_REQUEST_BYTES);
  });

  test("ignores a copy that is not smaller or does not sniff as the promised format", async () => {
    const refs = [inline("a.jpg", "image/jpeg", JPEG_MAGIC, 15_000_000)];
    const garbage: InlineImageReencoder = async () => new Uint8Array([1, 2, 3]);
    const bigger: InlineImageReencoder = async () => Buffer.concat([Buffer.from(JPEG_MAGIC), Buffer.alloc(16_000_000)]);

    expect(await fitInlineImagesToRequest(refs, garbage)).toEqual(refs);
    expect(await fitInlineImagesToRequest(refs, bigger)).toEqual(refs);
  });
});

describe("resolveSendableImageReference", () => {
  // Prod 2026-11-04 and 2026-11-09: an AVIF reference (a Webflow CDN URL ending
  // `.avif`, a workspace file named `style reference3d .avif`) failed every
  // call with a provider 400: OpenAI "unsupported mimetype ('image/avif')",
  // Google AI Studio "Unsupported image format for URL".
  let cwd = "";
  beforeAll(() => {
    cwd = mkdtempSync(join(tmpdir(), "sendable-image-"));
    writeFileSync(join(cwd, "style reference3d .avif"), avifHeader());
    writeFileSync(join(cwd, "logo.avif"), avifHeader({ alpha: true }));
    writeFileSync(join(cwd, "photo.png"), new Uint8Array(pngHeader(2)));
  });
  afterAll(() => rmSync(cwd, { recursive: true, force: true }));

  const webflowAvif = "https://cdn.prod.website-files.com/site/69682e91_Extensive%20Portfolio.avif?v=2";
  /** A fetch that answers every URL with `body`, recording what was asked. */
  function fakeFetch(body: Uint8Array | Error, status = 200) {
    const urls: string[] = [];
    const fetch: FetchLike = async (url) => {
      urls.push(String(url));
      if (body instanceof Error) throw body;
      return new Response(Buffer.from(body), { status });
    };
    return { urls, fetch };
  }

  test("an AVIF file in the workspace, a space in its name, is sent as a full-size JPEG copy", async () => {
    const { calls, reencode } = fakeReencoder({ null: 900 });

    const sent = await resolveSendableImageReference(
      "style reference3d .avif",
      { cwd, field: "reference_images" },
      { reencode },
    );

    expect(sent).toStartWith("data:image/jpeg;base64,");
    expect(calls).toEqual([{ inputBytes: avifHeader().length, mime: "image/avif", maxEdge: null, keepAlpha: false }]);
  });

  test("a transparent AVIF is sent as a PNG copy, so its transparency survives", async () => {
    const { calls, reencode } = fakeReencoder({ null: 900 });

    const sent = await resolveSendableImageReference("logo.avif", { cwd, field: "image_url" }, { reencode });

    expect(sent).toStartWith("data:image/png;base64,");
    expect(calls.map((call) => [call.mime, call.maxEdge, call.keepAlpha])).toEqual([["image/avif", null, true]]);
  });

  test("an AVIF data URI is converted by its bytes, whatever MIME type it declares", async () => {
    const avif = Buffer.from(avifHeader()).toString("base64");
    const { calls, reencode } = fakeReencoder({ null: 900 });

    for (const declared of ["image/avif", "image/png"]) {
      const sent = await resolveSendableImageReference(
        `data:${declared};base64,${avif}`,
        { cwd, field: "first_frame" },
        { reencode },
      );
      expect(sent).toStartWith("data:image/jpeg;base64,");
    }
    expect(calls).toHaveLength(2);
  });

  test("an HTTPS URL ending in .avif is downloaded and sent as a copy", async () => {
    const { calls, reencode } = fakeReencoder({ null: 900 });
    const { urls, fetch } = fakeFetch(avifHeader());

    const sent = await resolveSendableImageReference(webflowAvif, { cwd, field: "image_url" }, { reencode, fetch });

    expect(urls).toEqual([webflowAvif]);
    expect(sent).toStartWith("data:image/jpeg;base64,");
    expect(calls).toHaveLength(1);
  });

  test("an HTTPS reference is sent as the URL when it is not an .avif path, the download fails, or it is no AVIF", async () => {
    const { calls, reencode } = fakeReencoder({ null: 900 });
    const options = { cwd, field: "reference_images" } as const;

    const untouched = fakeFetch(avifHeader());
    expect(
      await resolveSendableImageReference("https://cdn.example.com/photo.png", options, {
        reencode,
        fetch: untouched.fetch,
      }),
    ).toBe("https://cdn.example.com/photo.png");
    expect(untouched.urls).toEqual([]);

    for (const { fetch } of [
      fakeFetch(new Error("redirect response rejected")),
      fakeFetch(avifHeader(), 404),
      fakeFetch(new Uint8Array(pngHeader(2))),
    ]) {
      expect(await resolveSendableImageReference(webflowAvif, options, { reencode, fetch })).toBe(webflowAvif);
    }
    expect(calls).toEqual([]);
  });

  test("the download goes through the pinned public fetch, which never reaches a private address", async () => {
    const reached: string[] = [];
    const fetch = createPinnedPublicFetch({
      lookup: (async () => [{ address: "10.0.0.7", family: 4 }]) as never,
      fetch: async (url) => {
        reached.push(String(url));
        return new Response(Buffer.from(avifHeader()));
      },
      maxBodyBytes: MAX_LOCAL_IMAGE_REFERENCE_BYTES,
    });

    const sent = await resolveSendableImageReference(
      "https://images.internal.example/a.avif",
      { cwd, field: "image_url" },
      { fetch },
    );

    expect(sent).toBe("https://images.internal.example/a.avif");
    expect(reached).toEqual([]);
  });

  test("every other reference is sent exactly as resolved, with no re-encode", async () => {
    const { calls, reencode } = fakeReencoder({ null: 900 });
    const png = `data:image/png;base64,${Buffer.from(pngHeader(2)).toString("base64")}`;

    expect(await resolveSendableImageReference("photo.png", { cwd, field: "image_url" }, { reencode })).toBe(png);
    expect(await resolveSendableImageReference(png, { cwd, field: "image_url" }, { reencode })).toBe(png);
    expect(calls).toEqual([]);
  });

  test("an AVIF ffmpeg cannot convert is sent as it was resolved, as before, for a model that reads AVIF", async () => {
    const garbage: InlineImageReencoder = async () => new Uint8Array([1, 2, 3]);
    const none: InlineImageReencoder = async () => null;
    const options = { cwd, field: "reference_images" } as const;
    const resolved = `data:image/avif;base64,${Buffer.from(avifHeader()).toString("base64")}`;

    for (const reencode of [none, garbage]) {
      expect(await resolveSendableImageReference("style reference3d .avif", options, { reencode })).toBe(resolved);
      expect(await resolveSendableImageReference(resolved, options, { reencode })).toBe(resolved);
      expect(
        await resolveSendableImageReference(webflowAvif, options, { reencode, fetch: fakeFetch(avifHeader()).fetch }),
      ).toBe(webflowAvif);
    }
  });

  test("a transparent AVIF whose alpha plane ffmpeg cannot pair is still sent, as an opaque JPEG", async () => {
    const calls: boolean[] = [];
    const reencode: InlineImageReencoder = async (_bytes, _mime, _maxEdge, keepAlpha) => {
      calls.push(keepAlpha);
      return keepAlpha ? null : new Uint8Array(JPEG_MAGIC);
    };

    const sent = await resolveSendableImageReference("logo.avif", { cwd, field: "image_url" }, { reencode });

    expect(sent).toStartWith("data:image/jpeg;base64,");
    expect(calls).toEqual([true, false]);
  });

  test("a tiled or overlaid AVIF never reaches ffmpeg, from either caller, and is sent as it was", async () => {
    // ffmpeg sizes a grid's canvas from the tiles' declared sizes and an overlay's
    // from its own offsets, while -max_pixels bounds each tile only: a small file
    // could make it allocate gigabytes on the Video Studio worker. Only a `dimg`
    // reference (or a compressed header that could hide one) makes ffmpeg compose.
    const dir = mkdtempSync(join(tmpdir(), "avif-composed-"));
    const marker = join(dir, "ran");
    const binary = join(dir, "ffmpeg");
    writeFileSync(binary, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
    chmodSync(binary, 0o755);
    try {
      const reencode: InlineImageReencoder = (bytes, mime, maxEdge, keepAlpha) =>
        reencodeImageWithFfmpeg(bytes, mime, maxEdge, keepAlpha, binary);
      const composedFiles = [
        avifHeader({ composed: { type: "grid", infeVersion: 2 } }),
        avifHeader({ composed: { type: "grid", infeVersion: 3 }, alpha: true }),
        avifHeader({ composed: { type: "iovl", infeVersion: 2 } }),
        avifHeader({ composed: { type: "grid", infeVersion: 2 }, nestedMeta: true }),
        // ffmpeg reads an item entry whatever its box tag says.
        avifHeader({ composed: { type: "grid", infeVersion: 2, infeTag: "zzzz" } }),
        avifHeader({ compressedHeader: true }),
      ];
      for (const file of composedFiles) {
        const uri = `data:image/avif;base64,${Buffer.from(file).toString("base64")}`;
        expect(await resolveSendableImageReference(uri, { cwd, field: "image_url" }, { reencode })).toBe(uri);
        await fitInlineImagesToRequest([inline("a.avif", "image/avif", [...file], 15_000_000)], reencode);
      }
      expect(existsSync(marker)).toBe(false);

      // A single-image AVIF, pixels stored first, is decoded.
      await reencodeImageWithFfmpeg(avifHeader({ mdatFirst: true }), "image/avif", null, false, binary);
      expect(existsSync(marker)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("box names inside pixel data stored before meta are not read as properties", () => {
    // `mdat` first holds the bytes "ispe" and "auxC"; only meta is searched for alpha.
    expect(mayHaveAlpha(avifHeader({ mdatFirst: true }), "image/avif")).toBe(false);
    expect(mayHaveAlpha(avifHeader({ mdatFirst: true, alpha: true }), "image/avif")).toBe(true);
  });

  test("an AVIF whose major brand is mif1 is recognised and converted", async () => {
    const { calls, reencode } = fakeReencoder({ null: 900 });
    const avif = `data:image/avif;base64,${Buffer.from(avifHeader({ mif1Major: true })).toString("base64")}`;

    expect(detectImageType(Buffer.from(avifHeader({ mif1Major: true })))?.mime).toBe("image/avif");
    expect(await resolveSendableImageReference(avif, { cwd, field: "image_url" }, { reencode })).toStartWith(
      "data:image/jpeg;base64,",
    );
    expect(calls).toHaveLength(1);
  });

  test("a mask declared PNG whose bytes are AVIF is refused as a mask, never sent as a JPEG", async () => {
    const { calls, reencode } = fakeReencoder({ null: 900 });
    const disguised = `data:image/png;base64,${Buffer.from(avifHeader()).toString("base64")}`;

    const rejected = await resolveSendableImageReference(
      disguised,
      { cwd, field: "mask_url", requirePng: true },
      { reencode },
    ).catch((err: unknown) => err);

    expect(rejected).toBeInstanceOf(InvalidImageReferenceError);
    expect(rejected).toMatchObject({ field: "mask_url", reason: "mask_must_be_png" });
    expect(calls).toEqual([]);
  });
});

describe("fitMediaJobImagesToRequest", () => {
  const big = inline("x", "image/jpeg", JPEG_MAGIC, 15_000_000).url;

  test("fits a Video Studio job's images and keeps every slot, empty ones included", async () => {
    const { reencode } = fakeReencoder({ null: 1_000_000 });

    const fitted = await fitMediaJobImagesToRequest([big, undefined, "https://cdn.test/ref.png"], reencode);

    expect(fitted[0]).toStartWith("data:image/jpeg;base64,");
    expect(fitted[0]?.length).toBeLessThan(big.length);
    expect(fitted.slice(1)).toEqual([undefined, "https://cdn.test/ref.png"]);
  });

  test("refuses a job it cannot fit with the facts a person reads on the job", async () => {
    await expect(fitMediaJobImagesToRequest([big], async () => null)).rejects.toThrow(
      "The connected images add up to 20.0 MB once encoded for upload, even as smaller copies; one generation request carries at most 19.0 MB. Connect smaller images.",
    );
  });
});

describe("buildReencodeArgs", () => {
  test("reads one frame of the sniffed format from stdin and writes a scaled high-quality JPEG to stdout", () => {
    expect(buildReencodeArgs("image/jpeg", 2048, false)).toEqual([
      "-hide_banner",
      "-loglevel",
      "error",
      "-threads",
      "1",
      "-max_pixels",
      "100000000",
      "-f",
      "jpeg_pipe",
      "-i",
      "pipe:0",
      "-frames:v",
      "1",
      "-vf",
      "scale=w='min(2048,iw)':h='min(2048,ih)':force_original_aspect_ratio=decrease",
      "-c:v",
      "mjpeg",
      "-q:v",
      "2",
      "-f",
      "image2pipe",
      "pipe:1",
    ]);
  });

  test("keeps full size without a scale filter, and transparency as RGBA PNG", () => {
    expect(buildReencodeArgs("image/webp", null, false)).not.toContain("-vf");
    expect(buildReencodeArgs("image/webp", null, false)).toContain("webp_pipe");
    expect(buildReencodeArgs("image/png", 1024, true).slice(-7)).toEqual([
      "-c:v",
      "png",
      "-pix_fmt",
      "rgba",
      "-f",
      "image2pipe",
      "pipe:1",
    ]);
  });

  test("reads an AVIF from a file with the ISO BMFF demuxer and merges its alpha plane back in", () => {
    const opaque = buildReencodeArgs("image/avif", null, false, "/tmp/copy/source");
    expect(opaque.slice(7, 11)).toEqual(["-f", "mov", "-i", "/tmp/copy/source"]);
    expect(opaque).not.toContain("-filter_complex");
    expect(opaque).not.toContain("-vf");

    const transparent = buildReencodeArgs("image/avif", 1024, true, "/tmp/copy/source");
    expect(transparent).not.toContain("-vf");
    expect(transparent[transparent.indexOf("-filter_complex") + 1]).toBe(
      "[0:v:0][0:v:1]alphamerge,scale=w='min(1024,iw)':h='min(1024,ih)':force_original_aspect_ratio=decrease",
    );
  });
});

describe("mayHaveAlpha", () => {
  test("reads alpha from the PNG colour type and a tRNS chunk", () => {
    expect(mayHaveAlpha(new Uint8Array(pngHeader(6)), "image/png")).toBe(true);
    expect(mayHaveAlpha(new Uint8Array(pngHeader(4)), "image/png")).toBe(true);
    expect(mayHaveAlpha(new Uint8Array(pngHeader(2)), "image/png")).toBe(false);
    expect(mayHaveAlpha(new Uint8Array(pngHeader(3, true)), "image/png")).toBe(true);
  });

  test("reads alpha from the WebP container and treats JPEG as opaque", () => {
    expect(mayHaveAlpha(webpHeader("VP8X", [0x10, 0, 0, 0]), "image/webp")).toBe(true);
    expect(mayHaveAlpha(webpHeader("VP8X", [0x00, 0, 0, 0]), "image/webp")).toBe(false);
    expect(mayHaveAlpha(webpHeader("VP8L", [0x2f, 0, 0, 0, 0x10]), "image/webp")).toBe(true);
    expect(mayHaveAlpha(webpHeader("VP8 ", [0, 0, 0, 0, 0]), "image/webp")).toBe(false);
    expect(mayHaveAlpha(new Uint8Array(JPEG_MAGIC), "image/jpeg")).toBe(false);
  });

  test("reads alpha from an AVIF alpha auxiliary image", () => {
    expect(mayHaveAlpha(avifHeader({ alpha: true }), "image/avif")).toBe(true);
    expect(mayHaveAlpha(avifHeader(), "image/avif")).toBe(false);
  });
});

describe("reencodeImageWithFfmpeg", () => {
  test("reports a missing binary as null instead of throwing", async () => {
    expect(
      await reencodeImageWithFfmpeg(new Uint8Array(JPEG_MAGIC), "image/jpeg", 2048, false, "/nonexistent/ffmpeg"),
    ).toBeNull();
  });

  test.skipIf(!FFMPEG)("turns two real 8 MB PNG photos into one request under the budget", async () => {
    const photo = ffmpegStill("color=c=gray:s=2400x1200,format=rgb24,noise=alls=60:allf=t", ["-c:v", "png"]);
    const url = `data:image/png;base64,${Buffer.from(photo).toString("base64")}`;
    const refs = [
      { input: "a.png", url },
      { input: "b.png", url },
    ];
    expect(inlineImageRequestBytes(refs)).toBeGreaterThan(MAX_INLINE_IMAGE_REQUEST_BYTES);

    const fitted = await fitInlineImagesToRequest(refs);

    expect(inlineImageRequestBytes(fitted)).toBeLessThanOrEqual(MAX_INLINE_IMAGE_REQUEST_BYTES);
    const copy = Buffer.from(fitted[0]?.url.split(",")[1] ?? "", "base64");
    expect(detectImageType(copy)?.mime).toBe("image/jpeg");
    // The first rung keeps full resolution.
    expect(ffprobeSize(copy)).toBe("2400x1200");
  });

  test.skipIf(!FFMPEG)("scales a large photo within the max edge and never up", async () => {
    const photo = ffmpegStill("testsrc2=size=4000x3000:rate=1", ["-c:v", "mjpeg", "-q:v", "2"]);
    const scaled = await reencodeImageWithFfmpeg(photo, "image/jpeg", 2048, false);
    const small = await reencodeImageWithFfmpeg(
      ffmpegStill("testsrc2=size=640x480:rate=1", ["-c:v", "mjpeg"]),
      "image/jpeg",
      2048,
      false,
    );

    expect(ffprobeSize(scaled as Uint8Array)).toBe("2048x1536");
    expect(ffprobeSize(small as Uint8Array)).toBe("640x480");
  });

  test.skipIf(!FFMPEG)("keeps a transparent PNG transparent", async () => {
    const logo = ffmpegStill("color=c=red@0.5:size=3000x2000,format=rgba", ["-c:v", "png"]);

    const out = await reencodeImageWithFfmpeg(logo, "image/png", 1024, true);

    expect(detectImageType(Buffer.from(out as Uint8Array))?.mime).toBe("image/png");
    expect(mayHaveAlpha(out as Uint8Array, "image/png")).toBe(true);
  });

  test.skipIf(!AV1_ENCODER)(
    "turns a real AVIF photo into a full-size JPEG and a transparent one into an RGBA PNG",
    async () => {
      const encodeAvif = (filter: string, alpha: boolean) => {
        const dir = mkdtempSync(join(tmpdir(), "avif-fixture-"));
        try {
          const out = join(dir, "fixture.avif");
          // ffmpeg writes an AVIF's alpha as a second, greyscale stream.
          const alphaStreams = alpha
            ? ["-filter_complex", "[0:v]format=yuva444p,split[c][a];[a]alphaextract[m]", "-map", "[c]", "-map", "[m]"]
            : [];
          const written = Bun.spawnSync(
            [
              FFMPEG as string,
              "-v",
              "error",
              "-f",
              "lavfi",
              "-i",
              filter,
              "-frames:v",
              "1",
              ...alphaStreams,
              "-c:v",
              AV1_ENCODER as string,
              "-still-picture",
              "1",
              out,
            ],
            { stderr: "pipe" },
          );
          expect(written.exitCode).toBe(0);
          return new Uint8Array(readFileSync(out));
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      };
      const photo = encodeAvif("testsrc2=size=1200x800:rate=1", false);
      const logo = encodeAvif("color=c=red@0.5:size=640x480,format=rgba", true);
      expect(detectImageType(Buffer.from(photo))?.mime).toBe("image/avif");
      expect(mayHaveAlpha(logo, "image/avif")).toBe(true);

      const jpeg = await reencodeImageWithFfmpeg(photo, "image/avif", null, false);
      const png = await reencodeImageWithFfmpeg(logo, "image/avif", null, true);

      expect(detectImageType(Buffer.from(jpeg as Uint8Array))?.mime).toBe("image/jpeg");
      expect(ffprobeSize(jpeg as Uint8Array)).toBe("1200x800");
      expect(detectImageType(Buffer.from(png as Uint8Array))?.mime).toBe("image/png");
      expect(mayHaveAlpha(png as Uint8Array, "image/png")).toBe(true);
      // The fixture is red at 50% opacity: the copy carries that alpha, not an opaque or empty plane.
      const rgba = Bun.spawnSync(
        [FFMPEG as string, "-v", "error", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"],
        { stdin: png as Uint8Array, stdout: "pipe" },
      ).stdout;
      let alphaSum = 0;
      for (let at = 3; at < rgba.length; at += 4) alphaSum += rgba[at] ?? 0;
      expect(Math.round(alphaSum / (rgba.length / 4))).toBeWithin(120, 136);
    },
  );

  test.skipIf(!FFMPEG)("applies the photo's EXIF orientation, so a portrait shot stays portrait", async () => {
    const landscape = ffmpegStill("testsrc2=size=600x400:rate=1", ["-c:v", "mjpeg"]);
    // APP1 Exif, little-endian TIFF, IFD0 with one entry: Orientation (0x0112) = 6 (rotate 90° CW).
    const tiff = [0x49, 0x49, 0x2a, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0];
    const payload = [...Buffer.from("Exif\0\0"), ...tiff];
    const app1 = [0xff, 0xe1, ((payload.length + 2) >> 8) & 0xff, (payload.length + 2) & 0xff, ...payload];
    const rotated = new Uint8Array([...landscape.subarray(0, 2), ...app1, ...landscape.subarray(2)]);

    const out = await reencodeImageWithFfmpeg(rotated, "image/jpeg", null, false);

    expect(ffprobeSize(out as Uint8Array)).toBe("400x600");
  });
});
