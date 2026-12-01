import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { StorageDriver } from "@/storage/driver.ts";
import { getTestPool, isDbReachable, type PgPool } from "../__tests__/setup.ts";
import { drainGalleryCoverCleanup, enqueueGalleryCoverCleanup } from "./cleanup.ts";
import { buildGalleryCoverStorageKey } from "./storage.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("gallery cover cleanup outbox (real Postgres)", () => {
  let pool: PgPool;
  beforeAll(async () => {
    pool = await getTestPool();
    const present = await pool.query<{ present: string | null }>(
      `SELECT to_regclass('gallery_cover_cleanup_jobs')::text AS present`,
    );
    if (!present.rows[0]?.present) {
      await pool.query(`CREATE TABLE gallery_cover_cleanup_jobs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(), render_id UUID NOT NULL,
        storage_key TEXT NOT NULL UNIQUE, attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), lease_token UUID,
        lease_expires_at TIMESTAMPTZ, last_error_code TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
    }
    await pool.query(`ALTER TABLE gallery_cover_cleanup_jobs
      ADD COLUMN IF NOT EXISTS gallery_item_id UUID,
      ADD COLUMN IF NOT EXISTS source_publish_id UUID,
      ADD COLUMN IF NOT EXISTS manifest_hash TEXT,
      ADD COLUMN IF NOT EXISTS render_spec_version TEXT,
      ADD COLUMN IF NOT EXISTS media_kind TEXT,
      ADD COLUMN IF NOT EXISTS sha256 TEXT,
      ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending',
      ADD COLUMN IF NOT EXISTS quarantined_at TIMESTAMPTZ`);
    await pool.query(`CREATE OR REPLACE FUNCTION enqueue_gallery_cover_cleanup_before_render_delete()
      RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.video_storage_key IS NOT NULL AND OLD.video_sha256 IS NOT NULL THEN
          INSERT INTO gallery_cover_cleanup_jobs(
            render_id, gallery_item_id, source_publish_id, manifest_hash,
            render_spec_version, media_kind, sha256, storage_key
          ) VALUES (
            OLD.id, OLD.gallery_item_id, OLD.source_publish_id, OLD.manifest_hash,
            OLD.render_spec_version, 'video', OLD.video_sha256, OLD.video_storage_key
          ) ON CONFLICT(storage_key) DO NOTHING;
        END IF;
        IF OLD.poster_storage_key IS NOT NULL AND OLD.poster_sha256 IS NOT NULL THEN
          INSERT INTO gallery_cover_cleanup_jobs(
            render_id, gallery_item_id, source_publish_id, manifest_hash,
            render_spec_version, media_kind, sha256, storage_key
          ) VALUES (
            OLD.id, OLD.gallery_item_id, OLD.source_publish_id, OLD.manifest_hash,
            OLD.render_spec_version, 'poster', OLD.poster_sha256, OLD.poster_storage_key
          ) ON CONFLICT(storage_key) DO NOTHING;
        END IF;
        RETURN OLD;
      END;
      $$`);
    await pool.query(`DROP TRIGGER IF EXISTS gallery_cover_cleanup_before_render_delete ON gallery_cover_renders`);
    await pool.query(`CREATE TRIGGER gallery_cover_cleanup_before_render_delete
      BEFORE DELETE ON gallery_cover_renders
      FOR EACH ROW EXECUTE FUNCTION enqueue_gallery_cover_cleanup_before_render_delete()`);
  });

  test("retains active media, deletes unreachable superseded media, retries failures, and never deletes unowned keys", async () => {
    await pool.query(
      `DELETE FROM gallery_cover_cleanup_jobs j
        WHERE NOT EXISTS (SELECT 1 FROM gallery_cover_renders r WHERE r.id = j.render_id)`,
    );
    const user = await pool.query<{ id: string }>(
      `INSERT INTO users(email, password_hash) VALUES ($1, 'x') RETURNING id`,
      [`gallery-cleanup-${randomUUID()}@test.local`],
    );
    const userId = user.rows[0]?.id;
    const item = await pool.query<{ id: string }>(
      `INSERT INTO gallery_items(title, status, is_published) VALUES ('cleanup', 'approved', TRUE) RETURNING id`,
    );
    const itemId = item.rows[0]?.id;
    if (!userId || !itemId) throw new Error("cleanup seed failed");
    const publish = await pool.query<{ id: string }>(
      `INSERT INTO gallery_publishes(gallery_item_id, status, provenance, entry_path, storage_prefix, manifest_hash, ready_at)
       VALUES ($1, 'ready', 'migration', 'index.html', $2, $2, NOW()) RETURNING id`,
      [itemId, "a".repeat(64)],
    );
    const publishId = publish.rows[0]?.id;
    if (!publishId) throw new Error("cleanup publish seed failed");
    const frozenPublishId = publishId;
    await pool.query(`UPDATE gallery_items SET active_publish_id = $2 WHERE id = $1`, [itemId, publishId]);
    const renderIds: string[] = [];

    async function insertRender(
      status: "ready" | "superseded" | "ambiguous",
      generation: number,
    ): Promise<{ id: string; videoKey: string }> {
      const renderId = randomUUID();
      const videoKey = buildGalleryCoverStorageKey({
        renderId,
        sourcePublishId: frozenPublishId,
        manifestHash: "a".repeat(64),
        renderSpecVersion: "gallery-cover-v1",
        digest: "b".repeat(64),
        kind: "video",
      });
      const posterKey = buildGalleryCoverStorageKey({
        renderId,
        sourcePublishId: frozenPublishId,
        manifestHash: "a".repeat(64),
        renderSpecVersion: "gallery-cover-v1",
        digest: "c".repeat(64),
        kind: "poster",
      });
      const result = await pool.query<{ id: string }>(
        `INSERT INTO gallery_cover_renders
           (id, gallery_item_id, source_publish_id, manifest_hash, render_spec_version, generation,
            status, idempotency_key, requested_by, video_storage_key, video_sha256, video_bytes,
            poster_storage_key, poster_sha256, poster_bytes, render_duration_ms, finished_at)
         VALUES ($1, $2, $3, $4, 'gallery-cover-v1', $5, $6, $7, $8, $9, $10, 100, $11, $12, 50, 1000, NOW())
         RETURNING id`,
        [
          renderId,
          itemId,
          publishId,
          "a".repeat(64),
          generation,
          status,
          `cleanup-${generation}`,
          userId,
          videoKey,
          "b".repeat(64),
          posterKey,
          "c".repeat(64),
        ],
      );
      const insertedId = result.rows[0]?.id;
      if (!insertedId) throw new Error("cleanup render seed failed");
      renderIds.push(insertedId);
      return { id: insertedId, videoKey };
    }

    const enqueueVideo = (renderId: string, storageKey: string) =>
      enqueueGalleryCoverCleanup(pool as never, {
        renderId,
        galleryItemId: itemId,
        sourcePublishId: frozenPublishId,
        manifestHash: "a".repeat(64),
        renderSpecVersion: "gallery-cover-v1",
        kind: "video",
        sha256: "b".repeat(64),
        storageKey,
      });

    const deleted: string[] = [];
    const storage = {
      delete: async (key: string) => {
        deleted.push(key);
      },
    } as StorageDriver;
    try {
      const active = await insertRender("ready", 1);
      await pool.query(`UPDATE gallery_items SET active_cover_render_id = $2 WHERE id = $1`, [itemId, active.id]);
      await enqueueVideo(active.id, active.videoKey);
      await expect(drainGalleryCoverCleanup(pool, storage)).resolves.toBe("retained");
      expect(deleted).toEqual([]);

      let readyFour: { id: string; videoKey: string } | null = null;
      for (const [status, generation] of [
        ["ready", 4],
        ["ready", 5],
        ["ambiguous", 6],
      ] as const) {
        const retainedRender = await insertRender(status, generation);
        if (generation === 4) readyFour = retainedRender;
        await enqueueVideo(retainedRender.id, retainedRender.videoKey);
        await expect(drainGalleryCoverCleanup(pool, storage)).resolves.toBe("retained");
        expect(deleted).not.toContain(retainedRender.videoKey);
      }
      if (!readyFour) throw new Error("generation four seed failed");
      const newest = await insertRender("ready", 8);
      await pool.query(`UPDATE gallery_items SET active_cover_render_id = $2 WHERE id = $1`, [itemId, newest.id]);
      await enqueueVideo(newest.id, newest.videoKey);
      await pool.query(`UPDATE gallery_cover_cleanup_jobs SET next_attempt_at = NOW() WHERE storage_key = $1`, [
        readyFour.videoKey,
      ]);
      for (let index = 0; index < 10 && !deleted.includes(readyFour.videoKey); index += 1) {
        await drainGalleryCoverCleanup(pool, storage);
      }
      expect(deleted).toContain(readyFour.videoKey);

      const stale = await insertRender("superseded", 2);
      await enqueueVideo(stale.id, stale.videoKey);
      for (let index = 0; index < 10 && !deleted.includes(stale.videoKey); index += 1) {
        await drainGalleryCoverCleanup(pool, storage);
      }
      expect(deleted).toContain(stale.videoKey);

      const retry = await insertRender("superseded", 3);
      await enqueueVideo(retry.id, retry.videoKey);
      await expect(
        drainGalleryCoverCleanup(pool, {
          delete: async () => {
            throw new Error("temporary");
          },
        } as unknown as StorageDriver),
      ).rejects.toThrow("temporary");
      const retryRow = await pool.query<{ attempts: number; lease_token: string | null; last_error_code: string }>(
        `SELECT attempts, lease_token, last_error_code FROM gallery_cover_cleanup_jobs WHERE storage_key = $1`,
        [retry.videoKey],
      );
      expect(retryRow.rows[0]).toEqual({ attempts: 1, lease_token: null, last_error_code: "delete_failed" });
      await pool.query(`UPDATE gallery_cover_cleanup_jobs SET next_attempt_at = NOW() WHERE storage_key = $1`, [
        retry.videoKey,
      ]);
      await expect(drainGalleryCoverCleanup(pool, storage)).resolves.toBe("deleted");

      const corruptKey = `files/${randomUUID()}/artifact.html`;
      await pool.query(
        `INSERT INTO gallery_cover_cleanup_jobs(
           render_id, gallery_item_id, source_publish_id, manifest_hash,
           render_spec_version, media_kind, sha256, storage_key
         ) VALUES ($1, $2, $3, $4, 'gallery-cover-v1', 'video', $5, $6)`,
        [randomUUID(), itemId, publishId, "a".repeat(64), "b".repeat(64), corruptKey],
      );
      await expect(drainGalleryCoverCleanup(pool, storage)).resolves.toBe("quarantined");
      expect(deleted).not.toContain(corruptKey);

      const crossOwnedKey = buildGalleryCoverStorageKey({
        renderId: active.id,
        sourcePublishId: frozenPublishId,
        manifestHash: "a".repeat(64),
        renderSpecVersion: "gallery-cover-v1",
        digest: "d".repeat(64),
        kind: "video",
      });
      await pool.query(
        `INSERT INTO gallery_cover_cleanup_jobs(
           render_id, gallery_item_id, source_publish_id, manifest_hash,
           render_spec_version, media_kind, sha256, storage_key
         ) VALUES ($1, $2, $3, $4, 'gallery-cover-v1', 'video', $5, $6)`,
        [stale.id, itemId, frozenPublishId, "a".repeat(64), "d".repeat(64), crossOwnedKey],
      );
      await expect(drainGalleryCoverCleanup(pool, storage)).resolves.toBe("quarantined");
      expect(deleted).not.toContain(crossOwnedKey);

      const cascade = await insertRender("superseded", 7);
      await pool.query(`DELETE FROM gallery_items WHERE id = $1`, [itemId]);
      const durableCascade = await pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
           FROM gallery_cover_cleanup_jobs
          WHERE render_id = $1`,
        [cascade.id],
      );
      expect(Number(durableCascade.rows[0]?.count)).toBe(2);
      for (let index = 0; index < 30 && !deleted.includes(cascade.videoKey); index += 1) {
        if ((await drainGalleryCoverCleanup(pool, storage)) === "idle") break;
      }
      expect(deleted).toContain(cascade.videoKey);
    } finally {
      await pool.query(`DELETE FROM gallery_cover_cleanup_jobs WHERE render_id = ANY($1::uuid[])`, [renderIds]);
      await pool.query(`DELETE FROM gallery_items WHERE id = $1`, [itemId]);
      await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    }
  });
});
