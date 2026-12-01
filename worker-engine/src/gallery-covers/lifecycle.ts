import type { PoolClient } from "pg";
import type { PgPool } from "@/db/pool.ts";
import { ConflictError, isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";
import { enqueueGalleryCoverCleanup, galleryCoverCleanupLockKey } from "./cleanup.ts";
import { type GalleryCoverMediaKind, validateGalleryCoverStorageOwnership } from "./storage.ts";
import {
  GALLERY_COVER_RENDER_SPEC_VERSION,
  type GalleryCoverCompletion,
  type GalleryCoverRenderJob,
  MAX_GALLERY_COVER_LEASE_SECONDS,
  parseGalleryCoverCompletion,
  parseGalleryCoverIdempotencyKey,
  sanitizeGalleryCoverErrorCode,
} from "./types.ts";

type Queryable = Pick<PgPool, "query">;

function mapJob(row: Record<string, unknown>): GalleryCoverRenderJob {
  return {
    id: String(row.id),
    galleryItemId: String(row.gallery_item_id),
    sourcePublishId: String(row.source_publish_id),
    manifestHash: String(row.manifest_hash),
    renderSpecVersion: String(row.render_spec_version),
    generation: Number(row.generation),
    status: row.status as GalleryCoverRenderJob["status"],
    idempotencyKey: String(row.idempotency_key),
    errorCode: typeof row.error_code === "string" ? sanitizeGalleryCoverErrorCode(row.error_code) : null,
  };
}

async function inTransaction<T>(pool: PgPool, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function admitGalleryCoverRender(
  pool: PgPool,
  args: { galleryItemId: string; requestedBy: string | null; idempotencyKey: string; renderSpecVersion?: string },
): Promise<{ job: GalleryCoverRenderJob; replay: boolean }> {
  const idempotencyKey = parseGalleryCoverIdempotencyKey(args.idempotencyKey);
  return inTransaction(pool, async (client) => {
    const itemResult = await client.query<{
      id: string;
      active_publish_id: string | null;
      manifest_hash: string | null;
    }>(
      `SELECT gi.id, gi.active_publish_id, gp.manifest_hash
         FROM gallery_items gi
         LEFT JOIN gallery_publishes gp ON gp.id = gi.active_publish_id AND gp.status = 'ready'
        WHERE gi.id = $1
        FOR UPDATE OF gi`,
      [args.galleryItemId],
    );
    const item = itemResult.rows[0];
    if (!item) throw new NotFoundError("Gallery item", args.galleryItemId);
    if (!item.active_publish_id || !item.manifest_hash) {
      throw new ConflictError("Gallery item has no active frozen publish to render");
    }

    const replay = await client.query<Record<string, unknown>>(
      `SELECT * FROM gallery_cover_renders WHERE gallery_item_id = $1 AND idempotency_key = $2`,
      [args.galleryItemId, idempotencyKey],
    );
    if (replay.rows[0]) return { job: mapJob(replay.rows[0]), replay: true };

    // Only live work coalesces. Terminal rows, including ambiguous receipts, are
    // never automatically replayed or requeued; a new key is a deliberate admission.
    const live = await client.query<Record<string, unknown>>(
      `SELECT * FROM gallery_cover_renders
        WHERE gallery_item_id = $1 AND source_publish_id = $2 AND manifest_hash = $3
          AND render_spec_version = $4 AND status IN ('queued', 'running')
        ORDER BY seq DESC LIMIT 1`,
      [
        args.galleryItemId,
        item.active_publish_id,
        item.manifest_hash,
        args.renderSpecVersion ?? GALLERY_COVER_RENDER_SPEC_VERSION,
      ],
    );
    if (live.rows[0]) return { job: mapJob(live.rows[0]), replay: true };

    const inserted = await client.query<Record<string, unknown>>(
      `INSERT INTO gallery_cover_renders
         (gallery_item_id, source_publish_id, manifest_hash, render_spec_version, generation, idempotency_key, requested_by)
       SELECT $1, $2, $3, $4, COALESCE(MAX(generation), 0) + 1, $5, $6
         FROM gallery_cover_renders WHERE gallery_item_id = $1
       RETURNING *`,
      [
        args.galleryItemId,
        item.active_publish_id,
        item.manifest_hash,
        args.renderSpecVersion ?? GALLERY_COVER_RENDER_SPEC_VERSION,
        idempotencyKey,
        args.requestedBy,
      ],
    );
    const job = inserted.rows[0];
    if (!job) throw new Error("admitGalleryCoverRender: INSERT returned no row");
    return { job: mapJob(job), replay: false };
  });
}

export async function claimNextGalleryCoverRender(
  pool: Queryable,
  args: { leaseToken: string; leaseDurationSeconds: number },
): Promise<GalleryCoverRenderJob | null> {
  if (
    !isValidUUID(args.leaseToken) ||
    !Number.isInteger(args.leaseDurationSeconds) ||
    args.leaseDurationSeconds < 1 ||
    args.leaseDurationSeconds > MAX_GALLERY_COVER_LEASE_SECONDS
  ) {
    throw new ValidationError("Invalid gallery cover lease");
  }
  const result = await pool.query<Record<string, unknown>>(
    `WITH candidate AS (
       SELECT id FROM gallery_cover_renders
        WHERE status = 'queued'
        ORDER BY created_at, id
        FOR UPDATE SKIP LOCKED
        LIMIT 1
     )
     UPDATE gallery_cover_renders r
        SET status = 'running', lease_token = $1,
            lease_expires_at = NOW() + ($2 * INTERVAL '1 second'),
            attempt_count = attempt_count + 1, started_at = COALESCE(started_at, NOW()), updated_at = NOW()
       FROM candidate
      WHERE r.id = candidate.id
      RETURNING r.*`,
    [args.leaseToken, args.leaseDurationSeconds],
  );
  return result.rows[0] ? mapJob(result.rows[0]) : null;
}

export async function renewGalleryCoverRenderLease(
  pool: Queryable,
  args: { renderId: string; leaseToken: string; leaseDurationSeconds: number },
): Promise<boolean> {
  if (
    !isValidUUID(args.renderId) ||
    !isValidUUID(args.leaseToken) ||
    !Number.isInteger(args.leaseDurationSeconds) ||
    args.leaseDurationSeconds < 1 ||
    args.leaseDurationSeconds > MAX_GALLERY_COVER_LEASE_SECONDS
  ) {
    throw new ValidationError("Invalid gallery cover lease renewal");
  }
  const result = await pool.query(
    `UPDATE gallery_cover_renders
        SET lease_expires_at = NOW() + ($3 * INTERVAL '1 second'), updated_at = NOW()
      WHERE id = $1 AND status = 'running' AND lease_token = $2 AND lease_expires_at > NOW()`,
    [args.renderId, args.leaseToken, args.leaseDurationSeconds],
  );
  return (result.rowCount ?? 0) === 1;
}

export async function stageGalleryCoverOutput(
  pool: PgPool,
  args: {
    renderId: string;
    leaseToken: string;
    kind: GalleryCoverMediaKind;
    storageKey: string;
    sha256: string;
    bytes: number;
  },
): Promise<void> {
  await inTransaction(pool, async (client) => {
    const locked = await client.query<{
      gallery_item_id: string;
      source_publish_id: string;
      manifest_hash: string;
      render_spec_version: string;
    }>(
      `SELECT gallery_item_id, source_publish_id, manifest_hash, render_spec_version
         FROM gallery_cover_renders
        WHERE id = $1 AND status = 'running' AND lease_token = $2 AND lease_expires_at > NOW()
        FOR UPDATE`,
      [args.renderId, args.leaseToken],
    );
    const row = locked.rows[0];
    if (!row) throw new ConflictError("Gallery cover render lease is no longer current");
    validateGalleryCoverStorageOwnership({
      key: args.storageKey,
      renderId: args.renderId,
      sourcePublishId: row.source_publish_id,
      manifestHash: row.manifest_hash,
      renderSpecVersion: row.render_spec_version,
      digest: args.sha256,
      kind: args.kind,
    });
    const columnPrefix = args.kind === "video" ? "video" : "poster";
    const staged = await client.query(
      `UPDATE gallery_cover_renders
          SET ${columnPrefix}_storage_key = $3, ${columnPrefix}_sha256 = $4,
              ${columnPrefix}_bytes = $5, updated_at = NOW()
        WHERE id = $1 AND status = 'running' AND lease_token = $2 AND lease_expires_at > NOW()
          AND (${columnPrefix}_storage_key IS NULL OR
               (${columnPrefix}_storage_key = $3 AND ${columnPrefix}_sha256 = $4 AND ${columnPrefix}_bytes = $5))`,
      [args.renderId, args.leaseToken, args.storageKey, args.sha256, args.bytes],
    );
    if ((staged.rowCount ?? 0) !== 1) throw new ConflictError("Gallery cover staged output identity changed");
    const cleanupObligation = await enqueueGalleryCoverCleanup(client, {
      renderId: args.renderId,
      galleryItemId: row.gallery_item_id,
      sourcePublishId: row.source_publish_id,
      manifestHash: row.manifest_hash,
      renderSpecVersion: row.render_spec_version,
      kind: args.kind,
      sha256: args.sha256,
      storageKey: args.storageKey,
    });
    if (cleanupObligation !== 1) throw new ConflictError("Gallery cover cleanup identity conflicts");
  });
}

export async function supersedeGalleryCoverRender(
  pool: Queryable,
  args: { renderId: string; leaseToken: string },
): Promise<{ settled: boolean }> {
  const result = await pool.query(
    `UPDATE gallery_cover_renders r
        SET status = 'superseded', lease_token = NULL, lease_expires_at = NULL,
            error_code = NULL, finished_at = NOW(), updated_at = NOW()
       FROM gallery_items gi
      WHERE r.id = $1 AND r.status = 'running' AND r.lease_token = $2
        AND r.lease_expires_at > NOW() AND gi.id = r.gallery_item_id
        AND gi.active_publish_id IS DISTINCT FROM r.source_publish_id`,
    [args.renderId, args.leaseToken],
  );
  return { settled: (result.rowCount ?? 0) === 1 };
}

export async function completeGalleryCoverRender(
  pool: PgPool,
  rawCompletion: GalleryCoverCompletion,
): Promise<{ outcome: "activated" | "superseded" }> {
  const args = parseGalleryCoverCompletion(rawCompletion);
  return inTransaction(pool, async (client) => {
    for (const storageKey of [args.videoStorageKey, args.posterStorageKey].sort()) {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [
        galleryCoverCleanupLockKey(storageKey),
      ]);
    }
    const locked = await client.query<{
      id: string;
      gallery_item_id: string;
      source_publish_id: string;
      manifest_hash: string;
      render_spec_version: string;
      status: string;
      lease_token: string | null;
      active_publish_id: string | null;
    }>(
      `SELECT r.id, r.gallery_item_id, r.source_publish_id, r.manifest_hash, r.render_spec_version,
              r.status, r.lease_token, gi.active_publish_id
         FROM gallery_cover_renders r
         JOIN gallery_items gi ON gi.id = r.gallery_item_id
        WHERE r.id = $1 AND r.lease_expires_at > NOW()
        FOR UPDATE OF r, gi`,
      [args.renderId],
    );
    const row = locked.rows[0];
    if (!row || row.status !== "running" || row.lease_token !== args.leaseToken) {
      throw new ConflictError("Gallery cover render lease is no longer current");
    }
    if (row.active_publish_id !== row.source_publish_id) {
      const superseded = await client.query(
        `UPDATE gallery_cover_renders
            SET status = 'superseded', lease_token = NULL, lease_expires_at = NULL,
                error_code = NULL, finished_at = NOW(), updated_at = NOW()
          WHERE id = $1 AND status = 'running' AND lease_token = $2`,
        [args.renderId, args.leaseToken],
      );
      if ((superseded.rowCount ?? 0) !== 1) throw new ConflictError("Gallery cover supersession lost its lease");
      return { outcome: "superseded" };
    }
    validateGalleryCoverStorageOwnership({
      key: args.videoStorageKey,
      renderId: args.renderId,
      sourcePublishId: row.source_publish_id,
      manifestHash: row.manifest_hash,
      renderSpecVersion: row.render_spec_version,
      digest: args.videoSha256,
      kind: "video",
    });
    validateGalleryCoverStorageOwnership({
      key: args.posterStorageKey,
      renderId: args.renderId,
      sourcePublishId: row.source_publish_id,
      manifestHash: row.manifest_hash,
      renderSpecVersion: row.render_spec_version,
      digest: args.posterSha256,
      kind: "poster",
    });

    const ready = await client.query(
      `UPDATE gallery_cover_renders
          SET status = 'ready', render_duration_ms = $9, lease_token = NULL, lease_expires_at = NULL,
              error_code = NULL, finished_at = NOW(), updated_at = NOW()
        WHERE id = $1 AND status = 'running' AND lease_token = $2
          AND video_storage_key = $3 AND poster_storage_key = $4
          AND video_sha256 = $5 AND poster_sha256 = $6
          AND video_bytes = $7 AND poster_bytes = $8`,
      [
        args.renderId,
        args.leaseToken,
        args.videoStorageKey,
        args.posterStorageKey,
        args.videoSha256,
        args.posterSha256,
        args.videoBytes,
        args.posterBytes,
        args.renderDurationMs,
      ],
    );
    if ((ready.rowCount ?? 0) !== 1) throw new ConflictError("Gallery cover completion lost its lease");
    const activated = await client.query(
      `UPDATE gallery_items
          SET active_cover_render_id = $2
        WHERE id = $1 AND active_publish_id = $3`,
      [row.gallery_item_id, args.renderId, row.source_publish_id],
    );
    if ((activated.rowCount ?? 0) !== 1) throw new ConflictError("Gallery cover source changed during completion");
    return { outcome: "activated" };
  });
}

async function settleWithoutActivation(
  pool: Queryable,
  args: { renderId: string; leaseToken: string; status: "failed" | "ambiguous"; errorCode: string },
): Promise<{ settled: boolean }> {
  const result = await pool.query(
    `UPDATE gallery_cover_renders
        SET status = $3, error_code = $4, lease_token = NULL, lease_expires_at = NULL,
            finished_at = NOW(), updated_at = NOW()
      WHERE id = $1 AND status = 'running' AND lease_token = $2 AND lease_expires_at > NOW()`,
    [args.renderId, args.leaseToken, args.status, sanitizeGalleryCoverErrorCode(args.errorCode)],
  );
  return { settled: (result.rowCount ?? 0) === 1 };
}

export function failGalleryCoverRender(
  pool: Queryable,
  args: { renderId: string; leaseToken: string; errorCode: string },
) {
  return settleWithoutActivation(pool, { ...args, status: "failed" });
}

export function markGalleryCoverRenderAmbiguous(
  pool: Queryable,
  args: { renderId: string; leaseToken: string; errorCode: string },
) {
  return settleWithoutActivation(pool, { ...args, status: "ambiguous" });
}

/** Expired work is terminalized as ambiguous; it is never returned to queued. */
export async function markExpiredGalleryCoverRendersAmbiguous(pool: Queryable): Promise<number> {
  const result = await pool.query(
    `UPDATE gallery_cover_renders
        SET status = 'ambiguous', error_code = 'lease_expired', lease_token = NULL, lease_expires_at = NULL,
            finished_at = NOW(), updated_at = NOW()
      WHERE status = 'running' AND lease_expires_at <= NOW()`,
  );
  return result.rowCount ?? 0;
}
