import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StorageDriver } from "@/storage/driver.ts";
import { LocalDiskDriver } from "@/storage/local-disk-driver.ts";
import { serveGalleryCover } from "./serving.ts";
import { buildGalleryCoverStorageKey } from "./storage.ts";

const id = "11111111-1111-4111-8111-111111111111";
const sourcePublishId = "22222222-2222-4222-8222-222222222222";
const manifestHash = "b".repeat(64);
const row = {
  storage_key: buildGalleryCoverStorageKey({
    renderId: id,
    sourcePublishId,
    manifestHash,
    renderSpecVersion: "gallery-cover-v1",
    digest: "a".repeat(64),
    kind: "video",
  }),
  bytes: 8,
  sha256: "a".repeat(64),
  source_publish_id: sourcePublishId,
  manifest_hash: manifestHash,
  render_spec_version: "gallery-cover-v1",
};
const storage = {
  head: async () => ({ size: 8, etag: "a".repeat(64), contentType: "video/mp4" }),
  getStream: async (_key: string, range?: { start: number; end?: number }) =>
    new Blob([range ? "abcd" : "abcdefgh"]).stream(),
} as unknown as StorageDriver;

describe("gallery cover serving guard", () => {
  test("serves active ready bytes with immutable headers and valid range", async () => {
    const pool = { query: async () => ({ rows: [row] }) } as never;
    const full = await serveGalleryCover({
      req: new Request("http://test/x"),
      relPath: `gallery-covers/${id}/cover.mp4`,
      pool,
      storage,
    });
    expect(full?.status).toBe(200);
    expect(full?.headers.get("Content-Type")).toBe("video/mp4");
    expect(full?.headers.get("Cache-Control")).toContain("immutable");
    expect(full?.headers.get("ETag")).toBe(`"sha256-${row.sha256}"`);
    const partial = await serveGalleryCover({
      req: new Request("http://test/x", { headers: { Range: "bytes=0-3" } }),
      relPath: `gallery-covers/${id}/cover.mp4`,
      pool,
      storage,
    });
    expect(partial?.status).toBe(206);
    expect(partial?.headers.get("Content-Range")).toBe("bytes 0-3/8");

    const suffix = await serveGalleryCover({
      req: new Request("http://test/x", { headers: { Range: "bytes=-3" } }),
      relPath: `gallery-covers/${id}/cover.mp4`,
      pool,
      storage,
    });
    expect(suffix?.status).toBe(206);
    expect(suffix?.headers.get("Content-Range")).toBe("bytes 5-7/8");

    const head = await serveGalleryCover({
      req: new Request("http://test/x", { method: "HEAD" }),
      relPath: `gallery-covers/${id}/cover.mp4`,
      pool,
      storage,
    });
    expect(head?.status).toBe(200);
    expect(await head?.text()).toBe("");

    const invalidRange = await serveGalleryCover({
      req: new Request("http://test/x", { headers: { Range: "bytes=8-9" } }),
      relPath: `gallery-covers/${id}/cover.mp4`,
      pool,
      storage,
    });
    expect(invalidRange?.status).toBe(416);
  });

  test("returns 404 for every state rejected by the database guard and rejects invalid paths", async () => {
    const pool = { query: async () => ({ rows: [] }) } as never;
    expect(
      (
        await serveGalleryCover({
          req: new Request("http://test/x"),
          relPath: `gallery-covers/${id}/poster.jpg`,
          pool,
          storage,
        })
      )?.status,
    ).toBe(404);
    expect(
      (
        await serveGalleryCover({
          req: new Request("http://test/x"),
          relPath: "gallery-covers/../cover.mp4",
          pool,
          storage,
        })
      )?.status,
    ).toBe(404);
  });

  test("returns 404 before storage access when the database storage key is tampered", async () => {
    let reads = 0;
    const pool = { query: async () => ({ rows: [{ ...row, storage_key: "gallery-covers/tampered.mp4" }] }) } as never;
    const response = await serveGalleryCover({
      req: new Request("http://test/x"),
      relPath: `gallery-covers/${id}/cover.mp4`,
      pool,
      storage: {
        ...storage,
        getStream: async () => {
          reads += 1;
          return new Blob().stream();
        },
      } as StorageDriver,
    });
    expect(response?.status).toBe(404);
    expect(reads).toBe(0);
  });

  test("returns 404 for a missing storage object, including HEAD", async () => {
    const pool = { query: async () => ({ rows: [row] }) } as never;
    const missing = { ...storage, head: async () => null } as StorageDriver;
    for (const method of ["GET", "HEAD"]) {
      const response = await serveGalleryCover({
        req: new Request("http://test/x", { method }),
        relPath: `gallery-covers/${id}/cover.mp4`,
        pool,
        storage: missing,
      });
      expect(response?.status).toBe(404);
    }
  });

  test("returns 404 without reading same-size tampered bytes for GET, range, and HEAD", async () => {
    const pool = { query: async () => ({ rows: [row] }) } as never;
    let reads = 0;
    const tampered = {
      ...storage,
      head: async () => ({ size: row.bytes, etag: "f".repeat(64), contentType: "video/mp4" }),
      getStream: async () => {
        reads += 1;
        return new Blob(["tampered"]).stream();
      },
    } as StorageDriver;
    for (const req of [
      new Request("http://test/x"),
      new Request("http://test/x", { headers: { Range: "bytes=0-3" } }),
      new Request("http://test/x", { method: "HEAD" }),
    ]) {
      const response = await serveGalleryCover({
        req,
        relPath: `gallery-covers/${id}/cover.mp4`,
        pool,
        storage: tampered,
      });
      expect(response?.status).toBe(404);
    }
    expect(reads).toBe(0);
  });

  test("serves canonical media through the real LocalDiskDriver while deriving MIME from media kind", async () => {
    const root = await mkdtemp(join(tmpdir(), "gallery-cover-local-storage-"));
    try {
      const driver = new LocalDiskDriver({ root });
      const bytes = Buffer.from("local-cover-bytes");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const storageKey = buildGalleryCoverStorageKey({
        renderId: id,
        sourcePublishId,
        manifestHash,
        renderSpecVersion: "gallery-cover-v1",
        digest: sha256,
        kind: "video",
      });
      await driver.put(storageKey, new Blob([bytes]).stream(), {
        contentType: "video/mp4",
        sizeBytes: bytes.byteLength,
      });
      const pool = {
        query: async () => ({
          rows: [
            {
              ...row,
              storage_key: storageKey,
              bytes: bytes.byteLength,
              sha256,
            },
          ],
        }),
      } as never;
      const response = await serveGalleryCover({
        req: new Request("http://test/x"),
        relPath: `gallery-covers/${id}/cover.mp4`,
        pool,
        storage: driver,
      });
      expect(response?.status).toBe(200);
      expect(response?.headers.get("Content-Type")).toBe("video/mp4");
      expect(await response?.text()).toBe(bytes.toString());
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("fully consumes a large LocalDiskDriver range response with exact identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "gallery-cover-local-range-"));
    try {
      const driver = new LocalDiskDriver({ root });
      const bytes = Uint8Array.from({ length: 1024 * 1024 + 37 }, (_, index) => (index * 31 + 17) % 256);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const storageKey = buildGalleryCoverStorageKey({
        renderId: id,
        sourcePublishId,
        manifestHash,
        renderSpecVersion: "gallery-cover-v1",
        digest: sha256,
        kind: "video",
      });
      await driver.put(storageKey, new Blob([bytes]).stream(), {
        contentType: "video/mp4",
        sizeBytes: bytes.byteLength,
      });
      const pool = {
        query: async () => ({
          rows: [
            {
              ...row,
              storage_key: storageKey,
              bytes: bytes.byteLength,
              sha256,
            },
          ],
        }),
      } as never;
      const start = 65_519;
      const end = 724_411;
      const response = await serveGalleryCover({
        req: new Request("http://test/x", { headers: { Range: `bytes=${start}-${end}` } }),
        relPath: `gallery-covers/${id}/cover.mp4`,
        pool,
        storage: driver,
      });

      if (!response) throw new Error("expected gallery cover response");
      expect(response?.status).toBe(206);
      expect(response?.headers.get("Content-Length")).toBe(String(end - start + 1));
      expect(response?.headers.get("Content-Range")).toBe(`bytes ${start}-${end}/${bytes.byteLength}`);
      const body = new Uint8Array(await response.arrayBuffer());
      const expected = bytes.slice(start, end + 1);
      expect(body.byteLength).toBe(expected.byteLength);
      expect(body).toEqual(expected);
      expect(createHash("sha256").update(body).digest("hex")).toBe(createHash("sha256").update(expected).digest("hex"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
