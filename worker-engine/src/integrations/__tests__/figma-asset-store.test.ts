import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ORIGINAL_ROOT = process.env.FIGMA_ASSET_STORE_ROOT;
let scratchRoot: string | null = null;

beforeEach(async () => {
  scratchRoot = await mkdtemp(join(tmpdir(), "figma-asset-store-"));
  process.env.FIGMA_ASSET_STORE_ROOT = scratchRoot;
});

afterEach(async () => {
  if (scratchRoot) await rm(scratchRoot, { recursive: true, force: true });
  scratchRoot = null;
  if (ORIGINAL_ROOT === undefined) delete process.env.FIGMA_ASSET_STORE_ROOT;
  else process.env.FIGMA_ASSET_STORE_ROOT = ORIGINAL_ROOT;
});

import * as mod from "../figma-asset-store.ts";

async function importFresh() {
  return mod;
}

describe("figma-asset-store", () => {
  test("put-then-get roundtrip returns the same bytes", async () => {
    const mod = await importFresh();
    const bytes = Buffer.from("hello-svg-bytes");
    const { path: storedPath, ext } = await mod.putStoredAsset("fileABC", "12:345", "svg", 2, bytes, "image/svg+xml");
    expect(storedPath.endsWith("/fileABC/12-345_svg_2.svg")).toBe(true);
    expect(ext).toBe("svg");

    const got = await mod.getStoredAsset("fileABC", "12:345", "svg", 2);
    expect(got).not.toBeNull();
    if (!got) throw new Error("unreachable");
    expect(got.bytes.equals(bytes)).toBe(true);
    expect(got.ext).toBe("svg");
    expect(got.path).toBe(storedPath);
  });

  test("miss returns null", async () => {
    const mod = await importFresh();
    const got = await mod.getStoredAsset("fileMISS", "1:2", "png", 2);
    expect(got).toBeNull();
  });

  test("path-traversal injection is rejected", async () => {
    const mod = await importFresh();
    const bytes = Buffer.from("x");
    await expect(mod.putStoredAsset("../etc", "1:2", "png", 2, bytes, "image/png")).rejects.toThrow();
    await expect(mod.putStoredAsset("ok", "../traverse", "png", 2, bytes, "image/png")).rejects.toThrow();
    await expect(mod.getStoredAsset("../etc", "1:2", "png", 2)).rejects.toThrow();
    expect(mod.parseSyntheticAssetUrl("https://somic-figma-store.local/..%2Fetc/x_png_2.png")).toBeNull();
  });

  test("delete-by-file-key wipes only that file's slot", async () => {
    const mod = await importFresh();
    await mod.putStoredAsset("fileA", "1:1", "png", 2, Buffer.from("a"), "image/png");
    await mod.putStoredAsset("fileA", "2:2", "png", 2, Buffer.from("b"), "image/png");
    await mod.putStoredAsset("fileB", "3:3", "png", 2, Buffer.from("c"), "image/png");

    const removed = await mod.deleteStoredAssets("fileA");
    expect(removed).toBe(2);

    expect(await mod.getStoredAsset("fileA", "1:1", "png", 2)).toBeNull();
    expect(await mod.getStoredAsset("fileA", "2:2", "png", 2)).toBeNull();
    const still = await mod.getStoredAsset("fileB", "3:3", "png", 2);
    expect(still).not.toBeNull();
  });

  test("mkdir recursive creates nested dirs on first put", async () => {
    const mod = await importFresh();
    const root = scratchRoot ?? "";
    await rm(root, { recursive: true, force: true });
    const { path: storedPath } = await mod.putStoredAsset("deepkey", "9:9", "png", 3, Buffer.from("z"), "image/png");
    expect(storedPath).toContain("/deepkey/9-9_png_3.png");
    const entries = await readdir(join(root, "deepkey"));
    expect(entries).toContain("9-9_png_3.png");
  });

  test("extFromContentType derives ext from content-type, falls back to format", async () => {
    const mod = await importFresh();
    expect(mod.extFromContentType("image/svg+xml", "png")).toBe("svg");
    expect(mod.extFromContentType("image/png", "svg")).toBe("png");
    expect(mod.extFromContentType("image/jpeg", "png")).toBe("jpg");
    expect(mod.extFromContentType("application/pdf", "png")).toBe("pdf");
    expect(mod.extFromContentType("application/octet-stream", "svg")).toBe("svg");
    expect(mod.extFromContentType("", "jpg")).toBe("jpg");
  });

  test("syntheticAssetUrl + parseSyntheticAssetUrl roundtrip", async () => {
    const mod = await importFresh();
    const url = mod.syntheticAssetUrl("fileABC", "12:345", "png", 2, "png");
    expect(url).toBe("https://somic-figma-store.local/fileABC/12-345_png_2.png");
    const parsed = mod.parseSyntheticAssetUrl(url);
    expect(parsed).not.toBeNull();
    if (!parsed) throw new Error("unreachable");
    expect(parsed.fileKey).toBe("fileABC");
    expect(parsed.nodeIdSafe).toBe("12-345");
    expect(parsed.format).toBe("png");
    expect(parsed.scale).toBe(2);
    expect(parsed.ext).toBe("png");
    expect(parsed.absolutePath.endsWith("/fileABC/12-345_png_2.png")).toBe(true);
  });

  test("parseSyntheticAssetUrl rejects foreign domains and bad shapes", async () => {
    const mod = await importFresh();
    expect(mod.parseSyntheticAssetUrl("https://figma.com/x/y_png_2.png")).toBeNull();
    expect(mod.parseSyntheticAssetUrl("http://somic-figma-store.local/x/y_png_2.png")).toBeNull();
    expect(mod.parseSyntheticAssetUrl("https://somic-figma-store.local/x/no-shape.png")).toBeNull();
    expect(mod.parseSyntheticAssetUrl("https://somic-figma-store.local/x/y_bogus_2.png")).toBeNull();
    expect(mod.parseSyntheticAssetUrl("https://somic-figma-store.local/x/y_png_9.png")).toBeNull();
    expect(mod.parseSyntheticAssetUrl("not a url")).toBeNull();
  });
});
