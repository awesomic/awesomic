/**
 * The worker-side reader behind a confined capture's own files: it holds at
 * most one file cap per file and one capture cap per page in memory, whatever
 * size the file claims or turns out to be, and asks a range-capable route for
 * a single byte before it reads a file whole.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { contentRangeTotal, createServedFileReader } from "../page-screenshot.ts";

const LIMITS = { fileBytes: 1024, captureBytes: 2048 };
const CHUNK_BYTES = 256;

let server: ReturnType<typeof Bun.serve>;
/** Bytes each path sent, keyed by path. */
const sent = new Map<string, number>();

function stream(path: string, total: number): ReadableStream<Uint8Array> {
  return new ReadableStream({
    pull(controller) {
      const done = sent.get(path) ?? 0;
      if (done >= total) return controller.close();
      sent.set(path, done + CHUNK_BYTES);
      controller.enqueue(new Uint8Array(CHUNK_BYTES));
    },
  });
}

/** Answers byte ranges the way the session-file route does: 206 with the full size, 416 past the end. */
function rangeAware(req: Request, path: string, size: number): Response {
  const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get("range") ?? "");
  if (!range) {
    sent.set(path, (sent.get(path) ?? 0) + size);
    return new Response(new Uint8Array(size));
  }
  const start = Number(range[1]);
  const end = Number(range[2]);
  if (end >= size) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  sent.set(path, (sent.get(path) ?? 0) + end - start + 1);
  return new Response(new Uint8Array(end - start + 1), {
    status: 206,
    headers: { "Content-Range": `bytes ${start}-${end}/${size}` },
  });
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/small.css") return new Response("h1{}", { headers: { "Content-Type": "text/css" } });
      if (pathname === "/declared-big.mp4") return new Response(new Uint8Array(LIMITS.fileBytes + 1));
      if (pathname.startsWith("/streamed-big")) return new Response(stream(pathname, 100 * LIMITS.fileBytes));
      if (pathname.startsWith("/mid")) return new Response(stream(pathname, LIMITS.fileBytes - CHUNK_BYTES));
      if (pathname === "/ranged-big.mp4") return rangeAware(req, pathname, 1000 * LIMITS.fileBytes);
      if (pathname === "/ranged-small.png") return rangeAware(req, pathname, LIMITS.fileBytes / 2);
      if (pathname === "/ranged-empty.txt") return rangeAware(req, pathname, 0);
      return new Response("Not Found", { status: 404 });
    },
  });
});

afterAll(() => {
  server.stop(true);
});

const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;

describe("createServedFileReader", () => {
  test("a file under the cap comes back whole with its headers", async () => {
    const served = await createServedFileReader(LIMITS)(url("/small.css"), "GET");
    expect(served.status).toBe(200);
    expect(served.body.toString()).toBe("h1{}");
    expect(served.headers["content-type"]).toBe("text/css");
    expect(served.headers["content-length"]).toBeUndefined();
  });

  test("a range-capable route: a file over the cap is refused after one probe byte", async () => {
    await expect(createServedFileReader(LIMITS)(url("/ranged-big.mp4"), "GET")).rejects.toThrow("declared length");
    expect(sent.get("/ranged-big.mp4")).toBe(1);
  });

  test("a range-capable route: a file within the cap is read whole and answered as 200", async () => {
    const served = await createServedFileReader(LIMITS)(url("/ranged-small.png"), "GET");
    expect(served.status).toBe(200);
    expect(served.body.byteLength).toBe(LIMITS.fileBytes / 2);
    expect(served.headers["content-range"]).toBeUndefined();
  });

  test("an empty file (416 to the probe) is still read", async () => {
    const served = await createServedFileReader(LIMITS)(url("/ranged-empty.txt"), "GET");
    expect(served.status).toBe(200);
    expect(served.body.byteLength).toBe(0);
  });

  test("a route that ignores ranges and declares more than the cap is refused", async () => {
    await expect(createServedFileReader(LIMITS)(url("/declared-big.mp4"), "GET")).rejects.toThrow("declared length");
  });

  test("a file with no length that streams past the cap is refused and none of it is kept", async () => {
    await expect(createServedFileReader(LIMITS)(url("/streamed-big.mp4"), "GET")).rejects.toThrow("file bytes");
  });

  test("files under the per-file cap still stop once the page's total passes the capture cap", async () => {
    const read = createServedFileReader(LIMITS);
    await read(url("/mid-1"), "GET");
    await read(url("/mid-2"), "GET");
    await expect(read(url("/mid-3"), "GET")).rejects.toThrow("capture bytes");
  });

  test("contentRangeTotal reads the full size from both Content-Range forms", () => {
    expect(contentRangeTotal("bytes 0-0/1048576")).toBe(1048576);
    expect(contentRangeTotal("bytes */0")).toBe(0);
    expect(contentRangeTotal("bytes 0-0/*")).toBeNull();
    expect(contentRangeTotal(null)).toBeNull();
  });
});
