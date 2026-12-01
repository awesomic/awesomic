import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { claimStorageCleanupPath, drainStorageCleanup } from "../video-storage-cleanup.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("restoring an upload URL against its pending cleanup (real PostgreSQL)", () => {
  let pool: PgPool;
  const created: { itemId: string; key: string }[] = [];

  beforeAll(async () => {
    pool = await getTestPool();
  });

  afterEach(async () => {
    for (const { itemId, key } of created.splice(0)) {
      await pool.query(`DELETE FROM video_storage_cleanup_jobs WHERE storage_path = $1`, [key]);
      await pool.query(`DELETE FROM gallery_items WHERE id = $1`, [itemId]);
    }
  });

  test("an upload URL stored in another letter case still keeps its file", async () => {
    const itemId = randomUUID();
    const mediaId = randomUUID();
    const key = `gallery/trends/${itemId}/${mediaId}.webp`;
    created.push({ itemId, key });
    await pool.query(
      `INSERT INTO gallery_items (id, title, category, thumbnail_url) VALUES ($1, 'Case', 'landing-page', $2)`,
      [itemId, `/trends/${itemId.toUpperCase()}/uploads/${mediaId.toUpperCase()}.WEBP`],
    );
    await pool.query(`INSERT INTO video_storage_cleanup_jobs (storage_path, next_attempt_at) VALUES ($1, NOW())`, [
      key,
    ]);
    const deleted: string[] = [];
    const driver = {
      delete: async (path: string) => {
        deleted.push(path);
      },
    } as unknown as StorageDriver;
    const result = await drainStorageCleanup({ pool, driver, limit: 1 });
    expect(deleted).toEqual([]);
    expect(result.retired).toBe(1);
  });

  test("a restore that commits while the drain runs keeps the file", async () => {
    // Two connections race exactly as an admin restore and the due cleanup would:
    // the restore claims the path and writes the URL; the drain starts meanwhile.
    const itemId = randomUUID();
    const mediaId = randomUUID();
    const url = `/trends/${itemId}/uploads/${mediaId}.mov`;
    const key = `gallery/trends/${itemId}/${mediaId}.mov`;
    created.push({ itemId, key });
    await pool.query(`INSERT INTO gallery_items (id, title, category) VALUES ($1, 'Restore', 'landing-page')`, [
      itemId,
    ]);
    await pool.query(`INSERT INTO video_storage_cleanup_jobs (storage_path, next_attempt_at) VALUES ($1, NOW())`, [
      key,
    ]);
    const deleted: string[] = [];
    const driver = {
      delete: async (path: string) => {
        deleted.push(path);
      },
    } as unknown as StorageDriver;

    const restore = await pool.connect();
    let drain: Promise<unknown> | null = null;
    try {
      await restore.query("BEGIN");
      await claimStorageCleanupPath(restore, key);
      drain = drainStorageCleanup({ pool, driver, limit: 1 });
      // Give the drain time to reach the job or the path lock before the restore commits.
      await Bun.sleep(200);
      await restore.query(`UPDATE gallery_items SET thumbnail_url = $1 WHERE id = $2`, [url, itemId]);
      await restore.query("COMMIT");
    } finally {
      restore.release();
    }
    await drain;

    expect(deleted).toEqual([]);
    const pending = await pool.query(`SELECT 1 FROM video_storage_cleanup_jobs WHERE storage_path = $1`, [key]);
    expect(pending.rows).toEqual([]);
  });
});
