import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { PgPool } from "@/db/pool.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { type GalleryCoverMediaKind, validateGalleryCoverStorageOwnership } from "./storage.ts";

const LOCK_PREFIX = "gallery-cover-cleanup:";

export interface GalleryCoverCleanupIdentity {
  renderId: string;
  galleryItemId: string;
  sourcePublishId: string;
  manifestHash: string;
  renderSpecVersion: string;
  kind: GalleryCoverMediaKind;
  sha256: string;
  storageKey: string;
}

export function galleryCoverCleanupLockKey(storageKey: string): string {
  return `${LOCK_PREFIX}${storageKey}`;
}

export async function enqueueGalleryCoverCleanup(
  queryable: Pick<PoolClient, "query">,
  identity: GalleryCoverCleanupIdentity,
): Promise<number> {
  validateGalleryCoverStorageOwnership({
    key: identity.storageKey,
    renderId: identity.renderId,
    sourcePublishId: identity.sourcePublishId,
    manifestHash: identity.manifestHash,
    renderSpecVersion: identity.renderSpecVersion,
    digest: identity.sha256,
    kind: identity.kind,
  });
  const result = await queryable.query(
    `INSERT INTO gallery_cover_cleanup_jobs(
       render_id, gallery_item_id, source_publish_id, manifest_hash,
       render_spec_version, media_kind, sha256, storage_key
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT(storage_key) DO UPDATE
       SET updated_at = gallery_cover_cleanup_jobs.updated_at
       WHERE gallery_cover_cleanup_jobs.render_id = EXCLUDED.render_id
         AND gallery_cover_cleanup_jobs.gallery_item_id = EXCLUDED.gallery_item_id
         AND gallery_cover_cleanup_jobs.source_publish_id = EXCLUDED.source_publish_id
         AND gallery_cover_cleanup_jobs.manifest_hash = EXCLUDED.manifest_hash
         AND gallery_cover_cleanup_jobs.render_spec_version = EXCLUDED.render_spec_version
         AND gallery_cover_cleanup_jobs.media_kind = EXCLUDED.media_kind
         AND gallery_cover_cleanup_jobs.sha256 = EXCLUDED.sha256
     RETURNING id`,
    [
      identity.renderId,
      identity.galleryItemId,
      identity.sourcePublishId,
      identity.manifestHash,
      identity.renderSpecVersion,
      identity.kind,
      identity.sha256,
      identity.storageKey,
    ],
  );
  return result.rowCount ?? 0;
}

type CleanupJob = {
  id: string;
  render_id: string;
  gallery_item_id: string;
  source_publish_id: string;
  manifest_hash: string;
  render_spec_version: string;
  media_kind: GalleryCoverMediaKind;
  sha256: string;
  storage_key: string;
};

function validateJobIdentity(job: CleanupJob): boolean {
  try {
    validateGalleryCoverStorageOwnership({
      key: job.storage_key,
      renderId: job.render_id,
      sourcePublishId: job.source_publish_id,
      manifestHash: job.manifest_hash,
      renderSpecVersion: job.render_spec_version,
      digest: job.sha256,
      kind: job.media_kind,
    });
    return true;
  } catch {
    return false;
  }
}

async function quarantine(client: PoolClient, jobId: string, reason: string): Promise<void> {
  await client.query(
    `UPDATE gallery_cover_cleanup_jobs
        SET status = 'quarantined', quarantined_at = NOW(), last_error_code = $2,
            lease_token = NULL, lease_expires_at = NULL, updated_at = NOW()
      WHERE id = $1`,
    [jobId, reason],
  );
}

export async function drainGalleryCoverCleanup(
  pool: PgPool,
  storage: StorageDriver,
): Promise<"idle" | "deleted" | "retained" | "quarantined"> {
  const client = await pool.connect();
  let claimed: { id: string; leaseToken: string } | null = null;
  let sessionLockKey: string | null = null;
  try {
    await client.query("BEGIN");
    const claimResult = await client.query<CleanupJob>(
      `SELECT id, render_id, gallery_item_id, source_publish_id, manifest_hash,
              render_spec_version, media_kind, sha256, storage_key
         FROM gallery_cover_cleanup_jobs
        WHERE status = 'pending' AND next_attempt_at <= NOW()
          AND (lease_expires_at IS NULL OR lease_expires_at < NOW())
        ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1`,
    );
    const job = claimResult.rows[0];
    if (!job) {
      await client.query("COMMIT");
      return "idle";
    }

    sessionLockKey = galleryCoverCleanupLockKey(job.storage_key);
    await client.query(`SELECT pg_advisory_lock(hashtextextended($1::text, 0))`, [sessionLockKey]);
    if (!validateJobIdentity(job)) {
      await quarantine(client, job.id, "invalid_identity");
      await client.query("COMMIT");
      return "quarantined";
    }

    const renderResult = await client.query<{
      gallery_item_id: string;
      source_publish_id: string;
      manifest_hash: string;
      render_spec_version: string;
      status: string;
      storage_key: string | null;
      sha256: string | null;
      active_cover_render_id: string | null;
      rollback_retained: boolean;
    }>(
      `SELECT r.gallery_item_id, r.source_publish_id, r.manifest_hash, r.render_spec_version,
              r.status,
              CASE WHEN $2 = 'video' THEN r.video_storage_key ELSE r.poster_storage_key END AS storage_key,
              CASE WHEN $2 = 'video' THEN r.video_sha256 ELSE r.poster_sha256 END AS sha256,
              gi.active_cover_render_id,
              r.id IN (
                SELECT id FROM gallery_cover_renders rr
                 WHERE rr.gallery_item_id = r.gallery_item_id AND rr.status = 'ready'
                 ORDER BY rr.generation DESC LIMIT 2
              ) AS rollback_retained
         FROM gallery_cover_renders r
         LEFT JOIN gallery_items gi ON gi.id = r.gallery_item_id
        WHERE r.id = $1`,
      [job.render_id, job.media_kind],
    );
    const render = renderResult.rows[0];
    if (
      render &&
      (render.gallery_item_id !== job.gallery_item_id ||
        render.source_publish_id !== job.source_publish_id ||
        render.manifest_hash !== job.manifest_hash ||
        render.render_spec_version !== job.render_spec_version ||
        render.storage_key !== job.storage_key ||
        render.sha256 !== job.sha256)
    ) {
      await quarantine(client, job.id, "ownership_mismatch");
      await client.query("COMMIT");
      return "quarantined";
    }

    const retained =
      render &&
      (render.status === "running" ||
        render.status === "ambiguous" ||
        render.active_cover_render_id === job.render_id ||
        (render.status === "ready" && render.rollback_retained));
    if (retained) {
      await client.query(
        `UPDATE gallery_cover_cleanup_jobs
            SET next_attempt_at = NOW() + INTERVAL '1 hour', updated_at = NOW()
          WHERE id = $1`,
        [job.id],
      );
      await client.query("COMMIT");
      return "retained";
    }

    const leaseToken = randomUUID();
    await client.query(
      `UPDATE gallery_cover_cleanup_jobs
          SET attempts = attempts + 1, lease_token = $2,
              lease_expires_at = NOW() + INTERVAL '5 minutes', updated_at = NOW()
        WHERE id = $1`,
      [job.id, leaseToken],
    );
    await client.query("COMMIT");
    claimed = { id: job.id, leaseToken };

    await storage.delete(job.storage_key);
    await client.query("BEGIN");
    await client.query(`DELETE FROM gallery_cover_cleanup_jobs WHERE id = $1 AND lease_token = $2`, [
      job.id,
      leaseToken,
    ]);
    await client.query("COMMIT");
    return "deleted";
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (claimed) {
      await client
        .query(
          `UPDATE gallery_cover_cleanup_jobs
              SET lease_token = NULL, lease_expires_at = NULL,
                  next_attempt_at = NOW() + (LEAST(3600, POWER(2, LEAST(attempts, 12))) * INTERVAL '1 second'),
                  last_error_code = 'delete_failed', updated_at = NOW()
            WHERE id = $1 AND lease_token = $2`,
          [claimed.id, claimed.leaseToken],
        )
        .catch(() => undefined);
    }
    throw error;
  } finally {
    if (sessionLockKey) {
      await client
        .query(`SELECT pg_advisory_unlock(hashtextextended($1::text, 0))`, [sessionLockKey])
        .catch(() => undefined);
    }
    client.release();
  }
}
