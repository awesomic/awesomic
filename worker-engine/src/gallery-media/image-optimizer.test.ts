import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  convertGalleryImageToWebp,
  GALLERY_IMAGE_MAX_CONCURRENT_CONVERSIONS,
  GALLERY_IMAGE_MAX_WIDTH,
  galleryMediaToolEnv,
  galleryWebpArgv,
  isAnimatedStill,
} from "./image-optimizer.ts";

function pngChunk(type: string, dataLength = 0): number[] {
  return [0, 0, 0, dataLength, ...[...type].map((c) => c.charCodeAt(0)), ...new Array(dataLength).fill(0), 0, 0, 0, 0];
}
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const STATIC_PNG = new Uint8Array([...PNG_SIGNATURE, ...pngChunk("IHDR", 13), ...pngChunk("IDAT", 2)]);
const ANIMATED_PNG = new Uint8Array([
  ...PNG_SIGNATURE,
  ...pngChunk("IHDR", 13),
  ...pngChunk("acTL", 8),
  ...pngChunk("IDAT", 2),
]);

function webpHeader(chunk: string, flags = 0): Uint8Array {
  const bytes = new Uint8Array(30);
  bytes.set(
    [..."RIFF"].map((c) => c.charCodeAt(0)),
    0,
  );
  bytes.set(
    [..."WEBP"].map((c) => c.charCodeAt(0)),
    8,
  );
  bytes.set(
    [...chunk].map((c) => c.charCodeAt(0)),
    12,
  );
  bytes[20] = flags;
  return bytes;
}

const MAGICK = Bun.which("magick");

async function galleryTempDirs(): Promise<string[]> {
  return (await readdir(tmpdir())).filter((name) => name.startsWith("gallery-media-"));
}

describe("gallery image optimizer", () => {
  test("builds a bounded, coder-pinned, first-frame WebP argv", () => {
    const argv = galleryWebpArgv("png", "/tmp/x/input", "/tmp/x/output.webp");
    expect(argv).toContain("png:/tmp/x/input[0]");
    expect(argv.at(-1)).toBe("webp:/tmp/x/output.webp");
    expect(GALLERY_IMAGE_MAX_WIDTH).toBe(1920);
    expect(argv).toContain("1920x>");
    expect(argv).toContain("-strip");
    expect(argv).toContain("-auto-orient");
    // Resource limits come before the input so a decompression bomb is refused while decoding.
    expect(argv.indexOf("-limit")).toBeLessThan(argv.indexOf("png:/tmp/x/input[0]"));
    // The pixel cache may never spill to disk, and the area fits in memory.
    const limit = (name: string) => argv[argv.indexOf(name) + 1];
    expect(limit("disk")).toBe("0");
    expect(limit("area")).toBe("48MP");
    expect(limit("thread")).toBe("1");
  });

  test("keeps the original instead of stacking conversions when every slot is busy", async () => {
    // A converter that blocks until released holds both slots.
    const dir = await Bun.$`mktemp -d`.text();
    const gate = `${dir.trim()}/release`;
    const slow = `${dir.trim()}/slow-magick`;
    await Bun.write(slow, `#!/bin/sh\nwhile [ ! -f ${gate} ]; do sleep 0.02; done\nexit 1\n`);
    await Bun.$`chmod +x ${slow}`;
    const held = Array.from({ length: GALLERY_IMAGE_MAX_CONCURRENT_CONVERSIONS }, () =>
      convertGalleryImageToWebp(STATIC_PNG, "image/png", { binary: slow }),
    );
    await Bun.sleep(50);
    const start = Date.now();
    expect(await convertGalleryImageToWebp(STATIC_PNG, "image/png", { binary: slow })).toBeNull();
    expect(Date.now() - start).toBeLessThan(40);
    await Bun.write(gate, "");
    expect(await Promise.all(held)).toEqual(held.map(() => null));
  });

  test("a background conversion waits for a free slot instead of giving up", async () => {
    const dir = (await Bun.$`mktemp -d`.text()).trim();
    const gate = `${dir}/release`;
    const runs = `${dir}/runs`;
    const slow = `${dir}/slow-magick`;
    await Bun.write(slow, `#!/bin/sh\necho run >> ${runs}\nwhile [ ! -f ${gate} ]; do sleep 0.02; done\nexit 1\n`);
    await Bun.$`chmod +x ${slow}`;
    const held = Array.from({ length: GALLERY_IMAGE_MAX_CONCURRENT_CONVERSIONS }, () =>
      convertGalleryImageToWebp(STATIC_PNG, "image/png", { binary: slow }),
    );
    await Bun.sleep(50);
    let settled = false;
    const waiting = convertGalleryImageToWebp(STATIC_PNG, "image/png", { binary: slow, waitForSlot: true }).then(
      (result) => {
        settled = true;
        return result;
      },
    );
    await Bun.sleep(100);
    expect(settled).toBe(false);
    await Bun.write(gate, "");
    await Promise.all(held);
    expect(await waiting).toBeNull();
    const runCount = (await Bun.file(runs).text()).trim().split("\n").length;
    expect(runCount).toBe(GALLERY_IMAGE_MAX_CONCURRENT_CONVERSIONS + 1);
  });

  test("passes the tool only PATH and its private temp dir", () => {
    const env = galleryMediaToolEnv(
      { PATH: "/usr/bin", DATABASE_URL: "postgres://secret", AWS_SECRET_ACCESS_KEY: "s" },
      "/tmp/d",
    );
    expect(env).toEqual({ PATH: "/usr/bin", MAGICK_TMPDIR: "/tmp/d", TMPDIR: "/tmp/d" });
  });

  test("detects animated PNG and WebP, and treats static ones as stills", () => {
    expect(isAnimatedStill(STATIC_PNG, "image/png")).toBe(false);
    expect(isAnimatedStill(ANIMATED_PNG, "image/png")).toBe(true);
    expect(isAnimatedStill(webpHeader("VP8X", 0x02), "image/webp")).toBe(true);
    expect(isAnimatedStill(webpHeader("VP8X", 0x10), "image/webp")).toBe(false);
    expect(isAnimatedStill(webpHeader("VP8 "), "image/webp")).toBe(false);
  });

  test("keeps GIFs and animated stills without running the converter", async () => {
    const binary = "/nonexistent/should-not-run";
    expect(await convertGalleryImageToWebp(new Uint8Array([0x47, 0x49, 0x46]), "image/gif", { binary })).toBeNull();
    expect(await convertGalleryImageToWebp(ANIMATED_PNG, "image/png", { binary })).toBeNull();
  });

  test("fails open to the original and cleans its temp dir when the binary is missing", async () => {
    const before = await galleryTempDirs();
    expect(await convertGalleryImageToWebp(STATIC_PNG, "image/png", { binary: "/nonexistent/magick" })).toBeNull();
    expect(await galleryTempDirs()).toEqual(before);
  });

  test("fails open when the binary exits non-zero", async () => {
    expect(await convertGalleryImageToWebp(STATIC_PNG, "image/png", { binary: "false" })).toBeNull();
  });

  test.skipIf(!MAGICK)(
    "re-encodes a wide PNG to a smaller WebP no wider than the cap (skipped: ImageMagick `magick` not on PATH)",
    async () => {
      const magick = MAGICK as string;
      const source = Bun.spawnSync([magick, "-size", "2400x1200", "plasma:fractal", "png:-"]);
      expect(source.exitCode).toBe(0);
      const png = new Uint8Array(source.stdout);
      const webp = await convertGalleryImageToWebp(png, "image/png");
      expect(webp).not.toBeNull();
      const out = webp as Uint8Array;
      expect(out.byteLength).toBeLessThan(png.byteLength);
      const identify = Bun.spawnSync([magick, "identify", "-format", "%m %w", "webp:-"], { stdin: out });
      expect(identify.stdout.toString()).toBe(`WEBP ${GALLERY_IMAGE_MAX_WIDTH}`);
    },
  );
});
