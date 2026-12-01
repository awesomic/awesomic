import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { buildDownloadCatalogJson } from "./src/lib/download-apps";
import {
  CHUNK_UPLOAD_MAX_BYTES,
  devLargeUploadPassthrough,
  downloadCatalogJson,
  uploadPassthroughHeaders,
} from "./vite.config";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function chunkMiddleware() {
  let middleware:
    | ((req: EventEmitter & Record<string, unknown>, res: Record<string, unknown>, next: () => void) => void)
    | undefined;
  const plugin = devLargeUploadPassthrough("3103");
  plugin.configureServer?.({
    middlewares: {
      use(value: typeof middleware) {
        middleware = value;
      },
    },
  } as never);
  if (!middleware) throw new Error("passthrough middleware missing");
  return middleware;
}

async function sendChunkBody(headers: Record<string, string>, body: Buffer) {
  const req = Object.assign(new EventEmitter(), {
    method: "PUT",
    url: "/api/files/f1/upload-chunks/0",
    headers,
    resume() {},
  });
  let ended = false;
  const res = {
    statusCode: 200,
    setHeader() {},
    end() {
      ended = true;
    },
  };
  let forwarded = 0;
  chunkMiddleware()(req, res, () => {
    forwarded += 1;
  });
  req.emit("data", body);
  req.emit("end");
  await Promise.resolve();
  return { statusCode: res.statusCode, ended, forwarded };
}

describe("dev chunk upload passthrough", () => {
  test("forwards browser length plus upload authority and integrity headers", () => {
    expect(
      uploadPassthroughHeaders({
        authorization: "Bearer token",
        "content-type": "application/octet-stream",
        "content-length": "4194304",
        "x-upload-offset": "4194304",
        "x-chunk-sha256": "a".repeat(64),
        cookie: "must-not-forward",
      }),
    ).toEqual({
      authorization: "Bearer token",
      "content-type": "application/octet-stream",
      "content-length": "4194304",
      "x-upload-offset": "4194304",
      "x-chunk-sha256": "a".repeat(64),
    });
  });

  test("rejects a declared chunk above 4 MiB before forwarding", async () => {
    let upstreamCalls = 0;
    globalThis.fetch = (async () => {
      upstreamCalls += 1;
      return new Response();
    }) as typeof fetch;

    const result = await sendChunkBody({ "content-length": String(CHUNK_UPLOAD_MAX_BYTES + 1) }, Buffer.alloc(0));

    expect(result).toEqual({ statusCode: 413, ended: true, forwarded: 0 });
    expect(upstreamCalls).toBe(0);
  });

  test("stops a missing or misleading length at byte 4 MiB + 1 without forwarding", async () => {
    let upstreamCalls = 0;
    globalThis.fetch = (async () => {
      upstreamCalls += 1;
      return new Response();
    }) as typeof fetch;
    const oversized = Buffer.alloc(CHUNK_UPLOAD_MAX_BYTES + 1);

    for (const headers of [{}, { "content-length": "1" }]) {
      const result = await sendChunkBody(headers, oversized);
      expect(result).toEqual({ statusCode: 413, ended: true, forwarded: 0 });
    }
    expect(upstreamCalls).toBe(0);
  });
});

describe("downloadCatalogJson", () => {
  test("emits download.json next to index.html in the production build", () => {
    const emitted: unknown[] = [];
    const generateBundle = downloadCatalogJson().generateBundle as (this: unknown) => void;
    generateBundle.call({ emitFile: (file: unknown) => emitted.push(file) });

    expect(emitted).toEqual([{ type: "asset", fileName: "download.json", source: buildDownloadCatalogJson() }]);
  });

  test("serves the same JSON at /download.json in dev", () => {
    let route = "";
    let handler: ((req: unknown, res: Record<string, unknown>) => void) | undefined;
    downloadCatalogJson().configureServer?.({
      middlewares: {
        use(path: string, value: typeof handler) {
          route = path;
          handler = value;
        },
      },
    } as never);
    const headers = new Map<string, string>();
    let body = "";
    handler?.(
      {},
      {
        setHeader: (name: string, value: string) => headers.set(name, value),
        end: (value: string) => {
          body = value;
        },
      },
    );

    expect(route).toBe("/download.json");
    expect(headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(body).toBe(buildDownloadCatalogJson());
  });
});
