import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import {
  drainVideoStorageCleanup,
  enqueueVideoStorageCleanup,
  videoStorageCleanupRetryDelayMs,
} from "../video-storage-cleanup.ts";

interface RecordedQuery {
  sql: string;
  params: unknown[];
}

function fakeDriver(deleted: string[], error?: Error): StorageDriver {
  return {
    kind: "local",
    put: async () => ({ etag: "unused" }),
    getStream: async () => new Response().body as ReadableStream,
    head: async () => null,
    delete: async (path) => {
      if (error) throw error;
      deleted.push(path);
    },
    copy: async () => {},
  };
}

function fakePool(opts: { referenced?: boolean; attempts?: number; storagePath?: string } = {}): {
  pool: PgPool;
  queries: RecordedQuery[];
} {
  const queries: RecordedQuery[] = [];
  let claimed = false;
  const query = async (sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    const text = sql.replace(/\s+/g, " ").trim();
    if (text.includes("FOR UPDATE SKIP LOCKED")) {
      if (claimed) return { rows: [], rowCount: 0 };
      claimed = true;
      return {
        rows: [
          {
            id: "cleanup-1",
            storage_path: opts.storagePath ?? "teams/t/video-projects/p/assets/a.mp4",
            attempts: opts.attempts ?? 1,
          },
        ],
        rowCount: 1,
      };
    }
    if (text.startsWith("SELECT 1 FROM video_assets")) {
      return { rows: opts.referenced ? [{ "?column?": 1 }] : [], rowCount: opts.referenced ? 1 : 0 };
    }
    if (text.startsWith("INSERT INTO video_storage_cleanup_jobs")) {
      const paths = params[0] as string[];
      return { rows: [], rowCount: paths.length };
    }
    return { rows: [], rowCount: 1 };
  };
  const client = { query, release: () => {} };
  return { pool: { query, connect: async () => client } as unknown as PgPool, queries };
}

describe("video storage cleanup outbox", () => {
  test("enqueues unique non-empty storage paths without resetting existing work", async () => {
    const { pool, queries } = fakePool();

    const inserted = await enqueueVideoStorageCleanup(pool, ["a.mp4", "a.mp4", "", "b.mp4"]);

    expect(inserted).toBe(2);
    const insert = queries.find((entry) => entry.sql.includes("INSERT INTO video_storage_cleanup_jobs"));
    expect(insert?.params[0]).toEqual(["a.mp4", "b.mp4"]);
    expect(insert?.params[1]).toBe(0);
    expect(insert?.sql).toContain("ON CONFLICT (storage_path) DO NOTHING");
  });

  test("a delayed enqueue holds the deletion back until its rollback window ends", async () => {
    const { pool, queries } = fakePool();

    await enqueueVideoStorageCleanup(pool, ["original.mov"], { delaySeconds: 86_400 });

    const insert = queries.find((entry) => entry.sql.includes("INSERT INTO video_storage_cleanup_jobs"));
    expect(insert?.params).toEqual([["original.mov"], 86_400]);
    expect(insert?.sql).toContain("NOW() + make_interval(secs => $2)");
  });

  test("claims lease-safely, deletes an unreferenced object, then removes its outbox row", async () => {
    const { pool, queries } = fakePool();
    const deleted: string[] = [];

    const result = await drainVideoStorageCleanup({ pool, driver: fakeDriver(deleted), limit: 1 });

    expect(result).toEqual({ claimed: 1, deleted: 1, retired: 0, retried: 0 });
    expect(deleted).toEqual(["teams/t/video-projects/p/assets/a.mp4"]);
    const claim = queries.find((entry) => entry.sql.includes("FOR UPDATE SKIP LOCKED"));
    expect(claim?.sql).toContain("lease_expires_at");
    const pathLock = queries.find((entry) => entry.sql.includes("pg_advisory_xact_lock"));
    expect(pathLock?.params).toEqual(["video-storage-cleanup:teams/t/video-projects/p/assets/a.mp4"]);
    const cleanupDelete = queries.find((entry) => entry.sql.includes("DELETE FROM video_storage_cleanup_jobs"));
    expect(cleanupDelete?.sql).toContain("attempts = $2");
    expect(cleanupDelete?.params).toEqual(["cleanup-1", 1]);
  });

  test("retires an existing high-attempt job for an authoritative asset without deleting its blob", async () => {
    const { pool, queries } = fakePool({ referenced: true, attempts: 41 });
    const deleted: string[] = [];

    const result = await drainVideoStorageCleanup({ pool, driver: fakeDriver(deleted), limit: 1 });

    expect(result).toEqual({ claimed: 1, deleted: 0, retired: 1, retried: 0 });
    expect(deleted).toEqual([]);
    const retirement = queries.find((entry) => entry.sql.includes("DELETE FROM video_storage_cleanup_jobs"));
    expect(retirement?.sql).toContain("attempts = $2");
    expect(retirement?.params).toEqual(["cleanup-1", 41]);
    expect(queries.some((entry) => entry.sql.includes("last_error"))).toBe(false);
    expect(queries.some((entry) => entry.sql.trim() === "COMMIT")).toBe(true);
  });

  test("treats a strict current Trend upload URL in any upload column as an authoritative blob", async () => {
    const itemId = "11111111-1111-4111-8111-111111111111";
    const mediaId = "22222222-2222-4222-8222-222222222222";
    const storagePath = `gallery/trends/${itemId}/${mediaId}.mp4`;
    const { pool, queries } = fakePool({ referenced: true, storagePath });
    const deleted: string[] = [];
    await drainVideoStorageCleanup({ pool, driver: fakeDriver(deleted), limit: 1 });
    const reference = queries.find((entry) => entry.sql.includes("FROM gallery_items"));
    expect(deleted).toEqual([]);
    // A still or clip slot pointed back at an original during the optimizer's
    // rollback window must keep that original alive, not only submitted_url.
    expect(reference?.sql).toContain("(gi.submitted_url), (gi.thumbnail_url), (gi.motion_url)");
    expect(reference?.sql).toContain("lower(upload.url) ~");
    expect(reference?.sql).toContain("gallery/trends/");
    expect(reference?.sql).toContain("\\.(jpg|jpeg|png|gif|webp|mp4|webm|mov)");
    expect(storagePath).toContain("gallery/trends/");
  });

  test("persistent driver failure stays queued with bounded exponential backoff", async () => {
    const { pool, queries } = fakePool({ attempts: 40 });

    const result = await drainVideoStorageCleanup({
      pool,
      driver: fakeDriver([], new Error("object store unavailable")),
      limit: 1,
    });

    expect(result).toEqual({ claimed: 1, deleted: 0, retired: 0, retried: 1 });
    const retry = queries.find(
      (entry) => entry.sql.includes("UPDATE video_storage_cleanup_jobs") && entry.sql.includes("last_error"),
    );
    expect(String(retry?.params[1])).toContain("object store unavailable");
    expect(retry?.params[2]).toBe(3_600);
    expect(queries.some((entry) => entry.sql.includes("DELETE FROM video_storage_cleanup_jobs"))).toBe(false);
    expect(queries.some((entry) => entry.sql.trim() === "ROLLBACK")).toBe(true);
  });

  test("retry delay doubles from five seconds and caps at one hour", () => {
    expect(videoStorageCleanupRetryDelayMs(1)).toBe(5_000);
    expect(videoStorageCleanupRetryDelayMs(2)).toBe(10_000);
    expect(videoStorageCleanupRetryDelayMs(3)).toBe(20_000);
    expect(videoStorageCleanupRetryDelayMs(40)).toBe(3_600_000);
  });
});
