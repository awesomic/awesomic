import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "../__tests__/setup.ts";
import {
  admitGalleryCoverRender,
  claimNextGalleryCoverRender,
  completeGalleryCoverRender,
  failGalleryCoverRender,
  markExpiredGalleryCoverRendersAmbiguous,
  stageGalleryCoverOutput,
} from "./lifecycle.ts";
import { buildGalleryCoverStorageKey } from "./storage.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("gallery cover lifecycle (real Postgres)", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
    // Local long-lived test databases may already contain the original 245
    // render table from before the same-number cleanup-outbox amendment.
    await pool.query(`CREATE TABLE IF NOT EXISTS gallery_cover_cleanup_jobs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), render_id UUID NOT NULL,
      storage_key TEXT NOT NULL UNIQUE, attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), lease_token UUID,
      lease_expires_at TIMESTAMPTZ, last_error_code TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await pool.query(`ALTER TABLE gallery_cover_cleanup_jobs
      ADD COLUMN IF NOT EXISTS gallery_item_id UUID,
      ADD COLUMN IF NOT EXISTS source_publish_id UUID,
      ADD COLUMN IF NOT EXISTS manifest_hash TEXT,
      ADD COLUMN IF NOT EXISTS render_spec_version TEXT,
      ADD COLUMN IF NOT EXISTS media_kind TEXT,
      ADD COLUMN IF NOT EXISTS sha256 TEXT,
      ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending',
      ADD COLUMN IF NOT EXISTS quarantined_at TIMESTAMPTZ`);
  });

  test("deduplicates admission, supersedes stale completion, and preserves last-good on failure", async () => {
    const user = await pool.query<{ id: string }>(
      `INSERT INTO users (email, password_hash)
       VALUES ($1, 'x') RETURNING id`,
      [`gallery-cover-${randomUUID()}@test.local`],
    );
    const userId = user.rows[0]?.id;
    const item = await pool.query<{ id: string }>(
      `INSERT INTO gallery_items (title, status, is_published)
       VALUES ('cover lifecycle', 'approved', TRUE) RETURNING id`,
    );
    const itemId = item.rows[0]?.id;
    if (!userId || !itemId) throw new Error("gallery cover seed failed");

    async function activatePublish(manifestHash: string): Promise<string> {
      const publish = await pool.query<{ id: string }>(
        `INSERT INTO gallery_publishes
           (gallery_item_id, status, provenance, entry_path, storage_prefix, manifest_hash, ready_at)
         VALUES ($1, 'ready', 'migration', 'index.html', $2, $2, NOW())
         RETURNING id`,
        [itemId, manifestHash],
      );
      const publishId = publish.rows[0]?.id;
      if (!publishId) throw new Error("gallery publish seed failed");
      await pool.query(`UPDATE gallery_items SET active_publish_id = $2 WHERE id = $1`, [itemId, publishId]);
      return publishId;
    }

    try {
      await activatePublish("a".repeat(64));
      const first = await admitGalleryCoverRender(pool, {
        galleryItemId: itemId,
        requestedBy: userId,
        idempotencyKey: "first",
      });
      const replay = await admitGalleryCoverRender(pool, {
        galleryItemId: itemId,
        requestedBy: userId,
        idempotencyKey: "first",
      });
      expect(replay).toEqual({ job: first.job, replay: true });

      const firstLease = randomUUID();
      expect((await claimNextGalleryCoverRender(pool, { leaseToken: firstLease, leaseDurationSeconds: 300 }))?.id).toBe(
        first.job.id,
      );
      await activatePublish("b".repeat(64));
      await expect(
        completeGalleryCoverRender(pool, {
          renderId: first.job.id,
          leaseToken: firstLease,
          videoStorageKey: `gallery-covers/${first.job.id}/cover.mp4`,
          posterStorageKey: `gallery-covers/${first.job.id}/poster.jpg`,
          videoSha256: "c".repeat(64),
          posterSha256: "d".repeat(64),
          videoBytes: 100,
          posterBytes: 50,
          renderDurationMs: 1_000,
        }),
      ).resolves.toEqual({ outcome: "superseded" });

      const second = await admitGalleryCoverRender(pool, {
        galleryItemId: itemId,
        requestedBy: userId,
        idempotencyKey: "second",
      });
      const secondLease = randomUUID();
      await claimNextGalleryCoverRender(pool, { leaseToken: secondLease, leaseDurationSeconds: 300 });
      const secondVideoKey = buildGalleryCoverStorageKey({
        renderId: second.job.id,
        sourcePublishId: second.job.sourcePublishId,
        manifestHash: second.job.manifestHash,
        renderSpecVersion: second.job.renderSpecVersion,
        digest: "e".repeat(64),
        kind: "video",
      });
      const secondPosterKey = buildGalleryCoverStorageKey({
        renderId: second.job.id,
        sourcePublishId: second.job.sourcePublishId,
        manifestHash: second.job.manifestHash,
        renderSpecVersion: second.job.renderSpecVersion,
        digest: "f".repeat(64),
        kind: "poster",
      });
      await stageGalleryCoverOutput(pool, {
        renderId: second.job.id,
        leaseToken: secondLease,
        kind: "video",
        storageKey: secondVideoKey,
        sha256: "e".repeat(64),
        bytes: 100,
      });
      await stageGalleryCoverOutput(pool, {
        renderId: second.job.id,
        leaseToken: secondLease,
        kind: "poster",
        storageKey: secondPosterKey,
        sha256: "f".repeat(64),
        bytes: 50,
      });
      await completeGalleryCoverRender(pool, {
        renderId: second.job.id,
        leaseToken: secondLease,
        videoStorageKey: secondVideoKey,
        posterStorageKey: secondPosterKey,
        videoSha256: "e".repeat(64),
        posterSha256: "f".repeat(64),
        videoBytes: 100,
        posterBytes: 50,
        renderDurationMs: 1_000,
      });
      const active = await pool.query<{ active_cover_render_id: string | null }>(
        `SELECT active_cover_render_id FROM gallery_items WHERE id = $1`,
        [itemId],
      );
      expect(active.rows[0]?.active_cover_render_id).toBe(second.job.id);

      const third = await admitGalleryCoverRender(pool, {
        galleryItemId: itemId,
        requestedBy: userId,
        idempotencyKey: "third",
      });
      const thirdLease = randomUUID();
      await claimNextGalleryCoverRender(pool, { leaseToken: thirdLease, leaseDurationSeconds: 300 });
      await failGalleryCoverRender(pool, {
        renderId: third.job.id,
        leaseToken: thirdLease,
        errorCode: "probe_rejected",
      });
      const afterFailure = await pool.query<{ active_cover_render_id: string | null }>(
        `SELECT active_cover_render_id FROM gallery_items WHERE id = $1`,
        [itemId],
      );
      expect(afterFailure.rows[0]?.active_cover_render_id).toBe(second.job.id);
    } finally {
      await pool.query(
        `DELETE FROM gallery_cover_cleanup_jobs
          WHERE render_id IN (SELECT id FROM gallery_cover_renders WHERE gallery_item_id = $1)`,
        [itemId],
      );
      await pool.query(`DELETE FROM gallery_items WHERE id = $1`, [itemId]);
      await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    }
  });

  test("lets the expiry sweeper exclusively terminalize an expired lease and permits only a deliberate new admission", async () => {
    const user = await pool.query<{ id: string }>(
      `INSERT INTO users (email, password_hash)
       VALUES ($1, 'x') RETURNING id`,
      [`gallery-cover-expiry-${randomUUID()}@test.local`],
    );
    const userId = user.rows[0]?.id;
    const item = await pool.query<{ id: string }>(
      `INSERT INTO gallery_items (title, status, is_published)
       VALUES ('cover expiry race', 'approved', TRUE) RETURNING id`,
    );
    const itemId = item.rows[0]?.id;
    if (!userId || !itemId) throw new Error("gallery cover expiry seed failed");

    try {
      const manifestHash = "1".repeat(64);
      const publish = await pool.query<{ id: string }>(
        `INSERT INTO gallery_publishes
           (gallery_item_id, status, provenance, entry_path, storage_prefix, manifest_hash, ready_at)
         VALUES ($1, 'ready', 'migration', 'index.html', $2, $2, NOW())
         RETURNING id`,
        [itemId, manifestHash],
      );
      const publishId = publish.rows[0]?.id;
      if (!publishId) throw new Error("gallery cover expiry publish seed failed");
      await pool.query(`UPDATE gallery_items SET active_publish_id = $2 WHERE id = $1`, [itemId, publishId]);

      const ready = await pool.query<{ id: string }>(
        `INSERT INTO gallery_cover_renders
           (gallery_item_id, source_publish_id, manifest_hash, render_spec_version, generation,
            status, idempotency_key, requested_by, video_storage_key, poster_storage_key,
            video_sha256, poster_sha256, video_bytes, poster_bytes, render_duration_ms, finished_at)
         VALUES ($1, $2, $3, 'gallery-cover-v1', 1, 'ready', 'last-good', $4,
                 'gallery-covers/last-good/cover.mp4', 'gallery-covers/last-good/poster.jpg',
                 $5, $6, 100, 50, 1000, NOW())
         RETURNING id`,
        [itemId, publishId, manifestHash, userId, "2".repeat(64), "3".repeat(64)],
      );
      const readyId = ready.rows[0]?.id;
      if (!readyId) throw new Error("gallery cover last-good seed failed");
      await pool.query(`UPDATE gallery_items SET active_cover_render_id = $2 WHERE id = $1`, [itemId, readyId]);

      const expired = await admitGalleryCoverRender(pool, {
        galleryItemId: itemId,
        requestedBy: userId,
        idempotencyKey: "expired-worker",
      });
      const expiredLease = randomUUID();
      await claimNextGalleryCoverRender(pool, { leaseToken: expiredLease, leaseDurationSeconds: 300 });
      await pool.query(
        `UPDATE gallery_cover_renders SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`,
        [expired.job.id],
      );

      const [staleSettlement] = await Promise.all([
        failGalleryCoverRender(pool, {
          renderId: expired.job.id,
          leaseToken: expiredLease,
          errorCode: "probe_rejected",
        }),
        markExpiredGalleryCoverRendersAmbiguous(pool),
      ]);
      expect(staleSettlement).toEqual({ settled: false });

      const terminal = await pool.query<{
        status: string;
        error_code: string | null;
        active_cover_render_id: string | null;
      }>(
        `SELECT r.status, r.error_code, gi.active_cover_render_id
           FROM gallery_cover_renders r
           JOIN gallery_items gi ON gi.id = r.gallery_item_id
          WHERE r.id = $1`,
        [expired.job.id],
      );
      expect(terminal.rows[0]).toEqual({
        status: "ambiguous",
        error_code: "lease_expired",
        active_cover_render_id: readyId,
      });

      // Ambiguous is terminal and never automatically requeued. A new job exists
      // only because an admin deliberately supplied a different idempotency key.
      const deliberateRerun = await admitGalleryCoverRender(pool, {
        galleryItemId: itemId,
        requestedBy: userId,
        idempotencyKey: "operator-rerun-after-ambiguous",
      });
      expect(deliberateRerun).toMatchObject({ replay: false, job: { generation: 3, status: "queued" } });
      const afterRerun = await pool.query<{ active_cover_render_id: string | null }>(
        `SELECT active_cover_render_id FROM gallery_items WHERE id = $1`,
        [itemId],
      );
      expect(afterRerun.rows[0]?.active_cover_render_id).toBe(readyId);
    } finally {
      await pool.query(`DELETE FROM gallery_items WHERE id = $1`, [itemId]);
      await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    }
  });
});
