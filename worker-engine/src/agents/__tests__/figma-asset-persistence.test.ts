import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { putStoredAsset } from "@/integrations/figma-asset-store.ts";
import { createLogger } from "@/shared/logger.ts";
import { persistFigmaAssetsInPhase } from "../figma-asset-persistence.ts";

const ORIGINAL_STORE_ROOT = process.env.FIGMA_ASSET_STORE_ROOT;
let storeRoot: string | null = null;

beforeAll(async () => {
  storeRoot = await mkdtemp(join(tmpdir(), "figma-persist-store-"));
  process.env.FIGMA_ASSET_STORE_ROOT = storeRoot;
});

afterAll(async () => {
  if (storeRoot) await rm(storeRoot, { recursive: true, force: true });
  if (ORIGINAL_STORE_ROOT === undefined) delete process.env.FIGMA_ASSET_STORE_ROOT;
  else process.env.FIGMA_ASSET_STORE_ROOT = ORIGINAL_STORE_ROOT;
});

const log = createLogger("test");

async function tmpPhaseDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "figma-persist-"));
}

function svgResponse(body = "<svg/>") {
  return new Response(body, { status: 200, headers: { "content-type": "image/svg+xml" } });
}

function pngResponse(bytes = new Uint8Array([1, 2, 3])) {
  return new Response(bytes, { status: 200, headers: { "content-type": "image/png" } });
}

describe("persistFigmaAssetsInPhase", () => {
  let scratch: string | null = null;
  afterEach(async () => {
    if (scratch) await rm(scratch, { recursive: true, force: true });
    scratch = null;
  });

  test("returns zeros when phaseDir has no html files", async () => {
    scratch = await tmpPhaseDir();
    const fetchImpl = (async () => {
      throw new Error("should not fetch");
    }) as unknown as typeof fetch;
    const result = await persistFigmaAssetsInPhase({ phaseDir: scratch, log, fetchImpl });
    expect(result).toEqual({
      filesScanned: 0,
      urlsFound: 0,
      downloaded: 0,
      failed: 0,
      rewrittenOccurrences: 0,
    });
  });

  test("downloads a figma signed url and rewrites the img src to a local path", async () => {
    scratch = await tmpPhaseDir();
    const url =
      "https://api-cdn.figma.com/resize/thumbnails/abc?expiration=1&signature=x&height=400&bucket=figma-alpha";
    const html = `<!doctype html><html><body><img src="${url}" alt="Logo" /></body></html>`;
    await writeFile(join(scratch, "index.html"), html);

    const calls: string[] = [];
    const fetchImpl = (async (target: string) => {
      calls.push(target);
      return svgResponse();
    }) as unknown as typeof fetch;

    const result = await persistFigmaAssetsInPhase({ phaseDir: scratch, log, fetchImpl });

    expect(calls).toEqual([url]);
    expect(result.urlsFound).toBe(1);
    expect(result.downloaded).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.rewrittenOccurrences).toBe(1);

    const newHtml = await readFile(join(scratch, "index.html"), "utf-8");
    expect(newHtml).not.toContain(url);
    expect(newHtml).toContain('src="./assets/');
  });

  test("dedupes identical urls across multiple img tags", async () => {
    scratch = await tmpPhaseDir();
    const url = "https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/abc.png";
    const html = `<img src="${url}"/><img src="${url}"/>`;
    await writeFile(join(scratch, "index.html"), html);

    let fetchCount = 0;
    const fetchImpl = (async () => {
      fetchCount += 1;
      return pngResponse();
    }) as unknown as typeof fetch;

    const result = await persistFigmaAssetsInPhase({ phaseDir: scratch, log, fetchImpl });

    expect(fetchCount).toBe(1);
    expect(result.urlsFound).toBe(1);
    expect(result.downloaded).toBe(1);
    expect(result.rewrittenOccurrences).toBe(2);

    const newHtml = await readFile(join(scratch, "index.html"), "utf-8");
    expect(newHtml).not.toContain(url);
  });

  test("leaves non-figma urls untouched", async () => {
    scratch = await tmpPhaseDir();
    const html = `<img src="https://example.com/logo.png"/><img src="https://unsplash.com/x.jpg"/>`;
    await writeFile(join(scratch, "index.html"), html);

    const fetchImpl = (async () => {
      throw new Error("should not fetch non-figma");
    }) as unknown as typeof fetch;

    const result = await persistFigmaAssetsInPhase({ phaseDir: scratch, log, fetchImpl });

    expect(result.urlsFound).toBe(0);
    expect(result.downloaded).toBe(0);

    const after = await readFile(join(scratch, "index.html"), "utf-8");
    expect(after).toContain("https://example.com/logo.png");
  });

  test("rejects http and private hosts (SSRF guard)", async () => {
    scratch = await tmpPhaseDir();
    const html = [
      `<img src="http://api-cdn.figma.com/x.png"/>`, // wrong scheme
      `<img src="https://figma.com.evil.io/x.png"/>`, // similar-looking hostname, not figma
      `<img src="https://127.0.0.1/figma.png"/>`, // loopback IP
    ].join("");
    await writeFile(join(scratch, "index.html"), html);

    const fetchImpl = (async () => {
      throw new Error("should not fetch — SSRF guard");
    }) as unknown as typeof fetch;

    const result = await persistFigmaAssetsInPhase({ phaseDir: scratch, log, fetchImpl });

    expect(result.urlsFound).toBe(0);
    expect(result.downloaded).toBe(0);
  });

  test("counts failed fetches without aborting batch", async () => {
    scratch = await tmpPhaseDir();
    const okUrl = "https://api-cdn.figma.com/ok.png";
    const badUrl = "https://api-cdn.figma.com/bad.png";
    const html = `<img src="${okUrl}"/><img src="${badUrl}"/>`;
    await writeFile(join(scratch, "index.html"), html);

    const fetchImpl = (async (target: string) => {
      return target === okUrl ? pngResponse() : new Response("", { status: 404 });
    }) as unknown as typeof fetch;

    const result = await persistFigmaAssetsInPhase({ phaseDir: scratch, log, fetchImpl });

    expect(result.urlsFound).toBe(2);
    expect(result.downloaded).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.rewrittenOccurrences).toBe(1);

    const after = await readFile(join(scratch, "index.html"), "utf-8");
    expect(after).toContain(badUrl);
    expect(after).not.toContain(okUrl);
  });

  test("picks filename extension from response Content-Type, not URL pathname", async () => {
    scratch = await tmpPhaseDir();
    // Figma signed URLs don't carry an extension in the pathname — `/resize/thumbnails/<uuid>`
    // with query-string-only metadata. The downloader must inspect the response Content-Type.
    const svgUrl = "https://api-cdn.figma.com/resize/thumbnails/abc?bucket=figma-alpha";
    const pngUrl = "https://api-cdn.figma.com/resize/thumbnails/def?bucket=figma-alpha";
    const html = `<img src="${svgUrl}"/><img src="${pngUrl}"/>`;
    await writeFile(join(scratch, "index.html"), html);

    const fetchImpl = (async (target: string) => {
      return target === svgUrl ? svgResponse() : pngResponse();
    }) as unknown as typeof fetch;

    const result = await persistFigmaAssetsInPhase({ phaseDir: scratch, log, fetchImpl });

    expect(result.downloaded).toBe(2);
    const after = await readFile(join(scratch, "index.html"), "utf-8");
    expect(after).toContain(".svg");
    expect(after).toContain(".png");
    expect(after).not.toMatch(/figma-\d\.png.*<svg/); // wouldn't appear anyway, but assert no svg-bytes-served-as-png mix
    // The SVG must NOT land at `.png` — that was the bug that broke <img> rendering.
    expect(after).not.toContain(svgUrl);
    expect(after).not.toContain(pngUrl);
  });

  test("resolves synthetic somic-figma-store.local URL from disk store, never fetches", async () => {
    scratch = await tmpPhaseDir();
    await putStoredAsset("fileXYZ", "1:2", "png", 2, Buffer.from([0xff, 0xd8, 0xff]), "image/png");
    const syntheticUrl = "https://somic-figma-store.local/fileXYZ/1-2_png_2.png";
    const html = `<img src="${syntheticUrl}"/>`;
    await writeFile(join(scratch, "index.html"), html);

    const fetchImpl = (async () => {
      throw new Error("should not fetch — synthetic URL resolves from disk");
    }) as unknown as typeof fetch;

    const result = await persistFigmaAssetsInPhase({ phaseDir: scratch, log, fetchImpl });

    expect(result.urlsFound).toBe(1);
    expect(result.downloaded).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.rewrittenOccurrences).toBe(1);

    const after = await readFile(join(scratch, "index.html"), "utf-8");
    expect(after).not.toContain(syntheticUrl);
    expect(after).toContain('src="./assets/');
  });

  test("synthetic URL with missing disk bytes is counted as failed, not fetched", async () => {
    scratch = await tmpPhaseDir();
    const syntheticUrl = "https://somic-figma-store.local/fileMISSING/9-9_png_2.png";
    const html = `<img src="${syntheticUrl}"/>`;
    await writeFile(join(scratch, "index.html"), html);

    const fetchImpl = (async () => {
      throw new Error("should not fetch — synthetic host never resolves to network");
    }) as unknown as typeof fetch;

    const result = await persistFigmaAssetsInPhase({ phaseDir: scratch, log, fetchImpl });

    expect(result.urlsFound).toBe(1);
    expect(result.downloaded).toBe(0);
    expect(result.failed).toBe(1);
  });

  test("synthetic and real figma URLs coexist — synthetic skips network, real fetches", async () => {
    scratch = await tmpPhaseDir();
    await putStoredAsset("fileABC", "2:2", "svg", 2, Buffer.from("<svg/>"), "image/svg+xml");
    const synthetic = "https://somic-figma-store.local/fileABC/2-2_svg_2.svg";
    const realUrl = "https://api-cdn.figma.com/resize/thumbnails/real?bucket=figma-alpha";
    const html = `<img src="${synthetic}"/><img src="${realUrl}"/>`;
    await writeFile(join(scratch, "index.html"), html);

    let fetchCalls = 0;
    const fetchImpl = (async () => {
      fetchCalls += 1;
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }) as unknown as typeof fetch;

    const result = await persistFigmaAssetsInPhase({ phaseDir: scratch, log, fetchImpl });

    expect(fetchCalls).toBe(1);
    expect(result.urlsFound).toBe(2);
    expect(result.downloaded).toBe(2);
  });

  test("revision swap across files writes new bytes — figma-0 collision regression", async () => {
    // Reproduces 2026-05-17 bug: revision flow copies parent media (an old
    // figma-0.png from file A) into the revision dir, then the agent rewrites
    // <img src> to a synthetic URL from file B. The post-processor saw a stale
    // figma-0.png on disk, skipped the write, and pointed the HTML at the
    // old file A asset instead of the new file B bytes.
    scratch = await tmpPhaseDir();
    // Parent media: fileA's Logo lands at figma-0.png (legacy index name).
    await mkdir(join(scratch, "assets"), { recursive: true });
    await writeFile(join(scratch, "assets/figma-0.png"), Buffer.from("OLD_A_LOGO_BYTES"));

    // Agent edits HTML to swap in fileB's Avatar synthetic URL.
    const newAvatar = "https://somic-figma-store.local/fileB-XYZ/42-49_png_1.png";
    await putStoredAsset("fileB-XYZ", "42:49", "png", 1, Buffer.from("NEW_B_AVATAR_BYTES"), "image/png");
    await writeFile(join(scratch, "index.html"), `<img src="${newAvatar}"/>`);

    const result = await persistFigmaAssetsInPhase({ phaseDir: scratch, log });
    expect(result.downloaded).toBe(1);

    // HTML must NOT point at the stale figma-0.png — that's the legacy index
    // collision. Content-addressed filename for synthetic URLs avoids it.
    const after = await readFile(join(scratch, "index.html"), "utf-8");
    expect(after).not.toContain("figma-0.png");
    expect(after).toMatch(/figma-fileB-XYZ-42-49-png1\.png/);

    // The stale parent asset stays untouched (revision copies didn't poison it).
    const stale = await readFile(join(scratch, "assets/figma-0.png"));
    expect(stale.toString()).toBe("OLD_A_LOGO_BYTES");
    // And the new bytes live alongside under a unique name.
    const newPath = join(scratch, "assets/figma-fileB-XYZ-42-49-png1.png");
    const newBytes = await readFile(newPath);
    expect(newBytes.toString()).toBe("NEW_B_AVATAR_BYTES");
  });

  test("processes slide.html when present", async () => {
    scratch = await tmpPhaseDir();
    const url = "https://api-cdn.figma.com/slide.png";
    await writeFile(join(scratch, "slide.html"), `<img src="${url}"/>`);

    const fetchImpl = (async () => pngResponse()) as unknown as typeof fetch;
    const result = await persistFigmaAssetsInPhase({ phaseDir: scratch, log, fetchImpl });

    expect(result.filesScanned).toBe(1);
    expect(result.downloaded).toBe(1);

    const after = await readFile(join(scratch, "slide.html"), "utf-8");
    expect(after).not.toContain(url);
  });
});
