import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ORIGINAL_ROOT = process.env.FIGMA_ASSET_STORE_ROOT;
let scratchRoot: string | null = null;

beforeEach(async () => {
  scratchRoot = await mkdtemp(join(tmpdir(), "mcp-figma-cache-"));
  process.env.FIGMA_ASSET_STORE_ROOT = scratchRoot;
});

afterEach(async () => {
  if (scratchRoot) await rm(scratchRoot, { recursive: true, force: true });
  scratchRoot = null;
  if (ORIGINAL_ROOT === undefined) delete process.env.FIGMA_ASSET_STORE_ROOT;
  else process.env.FIGMA_ASSET_STORE_ROOT = ORIGINAL_ROOT;
});

import { putStoredAsset } from "../../integrations/figma-asset-store.ts";
import { exportFigmaImagesThroughStore } from "../mcp-figma-export-cache.ts";

describe("exportFigmaImagesThroughStore", () => {
  test("first call fetches from Figma, saves bytes, returns synthetic urls", async () => {
    let exportCalls = 0;
    const exportImpl = (async (args: { nodeIds: string[] }) => {
      exportCalls += 1;
      const images: Record<string, string> = {};
      for (const id of args.nodeIds) {
        images[id] = `https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/${id}.png`;
      }
      return { images };
    }) as never;

    let fetchCalls = 0;
    const fetchImpl = (async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "image/png" },
      })) as unknown as typeof fetch;
    const wrappedFetch = ((...a: Parameters<typeof fetch>) => {
      fetchCalls += 1;
      return fetchImpl(...a);
    }) as typeof fetch;

    const result = await exportFigmaImagesThroughStore({
      fileKey: "fileK",
      nodeIds: ["1:2", "3:4"],
      format: "png",
      scale: 2,
      token: "tok",
      authKind: "pat",
      fetchImpl: wrappedFetch,
      exportImpl,
    });

    expect(exportCalls).toBe(1);
    expect(fetchCalls).toBe(2);
    expect(result.hits).toBe(0);
    expect(result.misses).toBe(2);
    expect(result.images["1:2"]).toBe("https://somic-figma-store.local/fileK/1-2_png_2.png");
    expect(result.images["3:4"]).toBe("https://somic-figma-store.local/fileK/3-4_png_2.png");
  });

  test("all-cache-hit skips Figma /v1/images entirely", async () => {
    await putStoredAsset("fileK", "1:2", "png", 2, Buffer.from([9, 9, 9]), "image/png");
    await putStoredAsset("fileK", "3:4", "png", 2, Buffer.from([8, 8, 8]), "image/png");

    let exportCalled = false;
    const exportImpl = (async () => {
      exportCalled = true;
      return { images: {} };
    }) as never;

    let fetched = false;
    const fetchImpl = (async () => {
      fetched = true;
      return new Response("", { status: 500 });
    }) as unknown as typeof fetch;

    const result = await exportFigmaImagesThroughStore({
      fileKey: "fileK",
      nodeIds: ["1:2", "3:4"],
      format: "png",
      scale: 2,
      token: "tok",
      authKind: "pat",
      fetchImpl,
      exportImpl,
    });

    expect(exportCalled).toBe(false);
    expect(fetched).toBe(false);
    expect(result.hits).toBe(2);
    expect(result.misses).toBe(0);
    expect(result.images["1:2"]).toBe("https://somic-figma-store.local/fileK/1-2_png_2.png");
  });

  test("partial-hit calls Figma only for missing ids", async () => {
    await putStoredAsset("fileK", "1:2", "svg", 2, Buffer.from("<svg/>"), "image/svg+xml");

    const exportedIds: string[] = [];
    const exportImpl = (async (args: { nodeIds: string[] }) => {
      for (const id of args.nodeIds) exportedIds.push(id);
      const images: Record<string, string> = {};
      for (const id of args.nodeIds) {
        images[id] = `https://api-cdn.figma.com/r/${id}`;
      }
      return { images };
    }) as never;

    const fetchImpl = (async () =>
      new Response("<svg/>", {
        status: 200,
        headers: { "content-type": "image/svg+xml" },
      })) as unknown as typeof fetch;

    const result = await exportFigmaImagesThroughStore({
      fileKey: "fileK",
      nodeIds: ["1:2", "9:9"],
      format: "svg",
      scale: 2,
      token: "tok",
      authKind: "pat",
      fetchImpl,
      exportImpl,
    });

    expect(exportedIds).toEqual(["9:9"]);
    expect(result.hits).toBe(1);
    expect(result.misses).toBe(1);
    expect(result.images["1:2"]).toBe("https://somic-figma-store.local/fileK/1-2_svg_2.svg");
    expect(result.images["9:9"]).toBe("https://somic-figma-store.local/fileK/9-9_svg_2.svg");
  });

  test("second call for the same id is a cache hit", async () => {
    let exportCalls = 0;
    const exportImpl = (async (args: { nodeIds: string[] }) => {
      exportCalls += 1;
      const images: Record<string, string> = {};
      for (const id of args.nodeIds) {
        images[id] = `https://api-cdn.figma.com/r/${id}`;
      }
      return { images };
    }) as never;

    const fetchImpl = (async () =>
      new Response(new Uint8Array([7]), {
        status: 200,
        headers: { "content-type": "image/png" },
      })) as unknown as typeof fetch;

    const first = await exportFigmaImagesThroughStore({
      fileKey: "fileK",
      nodeIds: ["5:5"],
      format: "png",
      scale: 2,
      token: "tok",
      authKind: "pat",
      fetchImpl,
      exportImpl,
    });
    expect(first.hits).toBe(0);
    expect(first.misses).toBe(1);

    const second = await exportFigmaImagesThroughStore({
      fileKey: "fileK",
      nodeIds: ["5:5"],
      format: "png",
      scale: 2,
      token: "tok",
      authKind: "pat",
      fetchImpl,
      exportImpl,
    });

    expect(exportCalls).toBe(1);
    expect(second.hits).toBe(1);
    expect(second.misses).toBe(0);
    expect(second.images["5:5"]).toBe("https://somic-figma-store.local/fileK/5-5_png_2.png");
  });

  test("missing disk bytes are re-fetched instead of trusting stale synthetic URLs", async () => {
    let exportCalls = 0;
    const exportImpl = (async (args: { nodeIds: string[] }) => {
      exportCalls += 1;
      const images: Record<string, string> = {};
      for (const id of args.nodeIds) images[id] = `https://api-cdn.figma.com/r/${id}`;
      return { images };
    }) as never;

    let fetchCalls = 0;
    const fetchImpl = (async () => {
      fetchCalls += 1;
      return new Response(new Uint8Array([7]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }) as unknown as typeof fetch;

    const first = await exportFigmaImagesThroughStore({
      fileKey: "fileK",
      nodeIds: ["7:7"],
      format: "png",
      scale: 2,
      token: "tok",
      authKind: "pat",
      fetchImpl,
      exportImpl,
    });
    expect(first.hits).toBe(0);
    expect(first.misses).toBe(1);

    if (!scratchRoot) throw new Error("scratchRoot missing");
    await rm(scratchRoot, { recursive: true, force: true });

    const second = await exportFigmaImagesThroughStore({
      fileKey: "fileK",
      nodeIds: ["7:7"],
      format: "png",
      scale: 2,
      token: "tok",
      authKind: "pat",
      fetchImpl,
      exportImpl,
    });

    expect(exportCalls).toBe(2);
    expect(fetchCalls).toBe(2);
    expect(second.hits).toBe(0);
    expect(second.misses).toBe(1);
    expect(second.images["7:7"]).toBe("https://somic-figma-store.local/fileK/7-7_png_2.png");
  });

  test("signed asset fetches have an abort signal", async () => {
    const exportImpl = (async () => ({
      images: { "8:8": "https://api-cdn.figma.com/r/8:8" },
    })) as never;

    let sawAbortSignal = false;
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      sawAbortSignal = init?.signal instanceof AbortSignal;
      return new Response(new Uint8Array([8]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }) as typeof fetch;

    await exportFigmaImagesThroughStore({
      fileKey: "fileK",
      nodeIds: ["8:8"],
      format: "png",
      scale: 2,
      token: "tok",
      authKind: "pat",
      fetchImpl,
      exportImpl,
      fetchTimeoutMs: 123,
    });

    expect(sawAbortSignal).toBe(true);
  });
});
