import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalDiskDriver } from "../local-disk-driver.ts";

function makeStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(bytes);
      ctrl.close();
    },
  });
}

function makeDeterministicBytes(size: number): Uint8Array {
  return Uint8Array.from({ length: size }, (_, index) => (index * 31 + 17) % 256);
}

async function readThroughEof(stream: ReadableStream): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const result = await reader.read();
    if (result.done) {
      expect(result.value).toBeUndefined();
      break;
    }
    const chunk = result.value as Uint8Array;
    chunks.push(chunk);
    size += chunk.byteLength;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

describe("LocalDiskDriver", () => {
  let root: string;
  let driver: LocalDiskDriver;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "somic-storage-"));
    await mkdir(root, { recursive: true });
    driver = new LocalDiskDriver({ root });
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("put → head → get round-trips bytes and computes an etag", async () => {
    const data = new TextEncoder().encode("hello world");
    const key = "teams/t/projects/p/files/f/v1.txt";
    const { etag } = await driver.put(key, makeStream(data), {
      contentType: "text/plain",
      sizeBytes: data.byteLength,
    });
    expect(etag).toHaveLength(64); // sha256 hex

    const head = await driver.head(key);
    expect(head?.size).toBe(data.byteLength);

    const stream = await driver.getStream(key);
    const readBack = await new Response(stream).text();
    expect(readBack).toBe("hello world");
  });

  test("head returns null for missing keys", async () => {
    expect(await driver.head("missing/key")).toBe(null);
  });

  test("getStream supports byte range", async () => {
    const data = new TextEncoder().encode("0123456789");
    const key = "teams/t/projects/p/files/range/v1.txt";
    await driver.put(key, makeStream(data), { contentType: "text/plain", sizeBytes: data.byteLength });
    const stream = await driver.getStream(key, { start: 2, end: 5 });
    const slice = await new Response(stream).text();
    expect(slice).toBe("2345"); // end is inclusive
  });

  test("large bounded and open-ended byte ranges terminate at EOF with exact bytes", async () => {
    const data = makeDeterministicBytes(1024 * 1024 + 37);
    const key = "teams/t/projects/p/files/large-range/v1.bin";
    await driver.put(key, makeStream(data), {
      contentType: "application/octet-stream",
      sizeBytes: data.byteLength,
    });

    const bounded = await readThroughEof(await driver.getStream(key, { start: 65_519, end: 721_233 }));
    expect(bounded.byteLength).toBe(721_233 - 65_519 + 1);
    expect(bounded).toEqual(data.slice(65_519, 721_234));

    const openEnded = await readThroughEof(await driver.getStream(key, { start: 724_156 }));
    expect(openEnded.byteLength).toBe(data.byteLength - 724_156);
    expect(openEnded).toEqual(data.slice(724_156));
  });

  test("range edges return one byte without leaking and an empty file reaches EOF", async () => {
    const data = makeDeterministicBytes(1024 * 1024 + 1);
    const key = "teams/t/projects/p/files/range-edges/v1.bin";
    await driver.put(key, makeStream(data), {
      contentType: "application/octet-stream",
      sizeBytes: data.byteLength,
    });

    const first = await readThroughEof(await driver.getStream(key, { start: 0, end: 0 }));
    expect(first).toEqual(data.slice(0, 1));
    const last = await readThroughEof(
      await driver.getStream(key, { start: data.byteLength - 1, end: data.byteLength - 1 }),
    );
    expect(last).toEqual(data.slice(-1));
    const pastLast = await readThroughEof(await driver.getStream(key, { start: data.byteLength }));
    expect(pastLast).toEqual(new Uint8Array());

    const emptyKey = "teams/t/projects/p/files/empty/v1.bin";
    await driver.put(emptyKey, makeStream(new Uint8Array()), {
      contentType: "application/octet-stream",
      sizeBytes: 0,
    });
    expect(await readThroughEof(await driver.getStream(emptyKey))).toEqual(new Uint8Array());
  });

  test("concurrent large ranged reads terminate independently with exact bytes", async () => {
    const data = makeDeterministicBytes(1024 * 1024 + 113);
    const key = "teams/t/projects/p/files/concurrent-ranges/v1.bin";
    await driver.put(key, makeStream(data), {
      contentType: "application/octet-stream",
      sizeBytes: data.byteLength,
    });

    const ranges = [
      { start: 0, end: 255 },
      { start: 131_071, end: 524_411 },
      { start: 900_000, end: data.byteLength - 1 },
    ];
    const reads = await Promise.all(ranges.map(async (range) => readThroughEof(await driver.getStream(key, range))));
    for (const [index, range] of ranges.entries()) {
      expect(reads[index]).toEqual(data.slice(range.start, range.end + 1));
    }
  });

  test("missing ranged objects surface an error while consuming the stream", async () => {
    const stream = await driver.getStream("missing/ranged-object.bin", { start: 0, end: 255 });
    await expect(new Response(stream).arrayBuffer()).rejects.toThrow();
  });

  test("delete removes the blob; idempotent when already missing", async () => {
    const key = "teams/t/projects/p/files/delete/v1.txt";
    await driver.put(key, makeStream(new Uint8Array([1, 2, 3])), {
      contentType: "application/octet-stream",
      sizeBytes: 3,
    });
    await driver.delete(key);
    expect(await driver.head(key)).toBe(null);
    await driver.delete(key); // no-throw on second delete
  });

  test("copy writes bytes to the new key", async () => {
    const data = new TextEncoder().encode("copy me");
    const src = "teams/t/projects/p/files/src/v1.txt";
    const dst = "teams/t/projects/p/files/dst/v1.txt";
    await driver.put(src, makeStream(data), { contentType: "text/plain", sizeBytes: data.byteLength });
    await driver.copy(src, dst);
    const readBack = await new Response(await driver.getStream(dst)).text();
    expect(readBack).toBe("copy me");
  });

  test("put rejects when stream exceeds declared sizeBytes", async () => {
    const key = "teams/t/projects/p/files/oversize/v1.txt";
    const data = new Uint8Array(1024);
    await expect(
      driver.put(key, makeStream(data), { contentType: "application/octet-stream", sizeBytes: 100 }),
    ).rejects.toThrow(/exceeds declared size_bytes/);
    expect(await driver.head(key)).toBe(null);
  });

  test("path-traversal key is rejected by put", async () => {
    await expect(
      driver.put("../etc/passwd", makeStream(new Uint8Array([1])), {
        contentType: "text/plain",
        sizeBytes: 1,
      }),
    ).rejects.toThrow(/invalid key/);
  });

  test("null-byte key is rejected by put", async () => {
    await expect(
      driver.put("teams/t/p/\0evil", makeStream(new Uint8Array([1])), {
        contentType: "text/plain",
        sizeBytes: 1,
      }),
    ).rejects.toThrow(/null byte/);
  });
});
