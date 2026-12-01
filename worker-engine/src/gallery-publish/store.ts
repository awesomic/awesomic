/**
 * `gallery_publishes` / `gallery_publish_files` persistence — the durable
 * record of a freeze attempt, separate from `freeze.ts`'s pure orchestration
 * so the DB writes can be tested and reasoned about on their own.
 *
 * Lifecycle: insertPendingGalleryPublish (before freezing, so the row's own
 * id can seed the idempotency key) -> freeze -> markGalleryPublishReady or
 * markGalleryPublishFailed -> (only on approval) activateGalleryPublish.
 */

import type { PgPool } from "../db/pool.ts";
import type { GalleryFreezeRejection } from "./freeze.ts";

export type GalleryPublishProvenance = "submission" | "admin-direct-add" | "migration";

export interface PendingGalleryPublish {
  id: string;
  galleryItemId: string;
  entryPath: string;
}

export async function insertPendingGalleryPublish(
  pool: PgPool,
  args: {
    galleryItemId: string;
    provenance: GalleryPublishProvenance;
    entryPath: string;
    sourceRunId?: string | null;
    sourceUrl?: string | null;
    createdBy?: string | null;
  },
): Promise<PendingGalleryPublish> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO gallery_publishes (gallery_item_id, status, provenance, entry_path, source_run_id, source_url, created_by)
     VALUES ($1, 'pending', $2, $3, $4, $5, $6)
     RETURNING id`,
    [
      args.galleryItemId,
      args.provenance,
      args.entryPath,
      args.sourceRunId ?? null,
      args.sourceUrl ?? null,
      args.createdBy ?? null,
    ],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error("insertPendingGalleryPublish: INSERT returned no id");
  return { id, galleryItemId: args.galleryItemId, entryPath: args.entryPath };
}

export async function markGalleryPublishReady(
  pool: PgPool,
  args: {
    publishId: string;
    storagePrefix: string;
    manifestHash: string;
    files: readonly { path: string; storageKey: string; mimeType: string; sizeBytes: number; sha256: string }[];
  },
): Promise<string> {
  // Production callers pass a Pool; transaction owners may pass a PoolClient
  // through this query-only boundary. Own a transaction only when this function
  // checks out the connection itself.
  const poolShape = pool as unknown as { connect?: unknown; release?: unknown };
  const ownsTransaction = typeof poolShape.connect === "function" && typeof poolShape.release !== "function";
  const checkedOutClient = ownsTransaction ? await pool.connect() : null;
  const client = checkedOutClient ?? pool;
  try {
    if (ownsTransaction) await client.query("BEGIN");

    const pending = await client.query<{ gallery_item_id: string }>(
      `SELECT gallery_item_id FROM gallery_publishes WHERE id = $1 AND status = 'pending'`,
      [args.publishId],
    );
    const galleryItemId = pending.rows[0]?.gallery_item_id;
    if (!galleryItemId) throw new Error("markGalleryPublishReady: pending publish was not found");

    // Serialize only identical item+digest transitions. The loser waits, then
    // reuses the winner's ready row instead of hitting the partial unique index.
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `${galleryItemId}:${args.manifestHash}`,
    ]);
    const duplicate = await client.query<{ id: string }>(
      `SELECT id FROM gallery_publishes
        WHERE gallery_item_id = $1 AND manifest_hash = $2 AND status = 'ready'`,
      [galleryItemId, args.manifestHash],
    );
    const duplicateId = duplicate.rows[0]?.id;
    if (duplicateId) {
      await client.query(`DELETE FROM gallery_publishes WHERE id = $1 AND status = 'pending'`, [args.publishId]);
      if (ownsTransaction) await client.query("COMMIT");
      return duplicateId;
    }

    // One statement keeps the status flip and manifest rows atomic: `ready`
    // always implies a complete gallery_publish_files set.
    await client.query(
      `WITH flipped AS (
         UPDATE gallery_publishes
            SET status = 'ready', storage_prefix = $2, manifest_hash = $3, ready_at = NOW()
          WHERE id = $1 AND status = 'pending'
       )
       INSERT INTO gallery_publish_files (gallery_publish_id, relative_path, storage_key, mime_type, size_bytes, sha256)
       SELECT $1, f.relative_path, f.storage_key, f.mime_type, f.size_bytes, f.sha256
         FROM unnest($4::text[], $5::text[], $6::text[], $7::bigint[], $8::text[])
           AS f(relative_path, storage_key, mime_type, size_bytes, sha256)`,
      [
        args.publishId,
        args.storagePrefix,
        args.manifestHash,
        args.files.map((f) => f.path),
        args.files.map((f) => f.storageKey),
        args.files.map((f) => f.mimeType),
        args.files.map((f) => f.sizeBytes),
        args.files.map((f) => f.sha256),
      ],
    );
    if (ownsTransaction) await client.query("COMMIT");
    return args.publishId;
  } catch (error) {
    if (ownsTransaction) await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    checkedOutClient?.release();
  }
}

function firstFailureCode(rejections: readonly GalleryFreezeRejection[]): string {
  return rejections[0]?.code ?? "GALLERY_FREEZE_UNKNOWN";
}

export async function markGalleryPublishFailed(
  pool: PgPool,
  args: { publishId: string; rejections: readonly GalleryFreezeRejection[] },
): Promise<void> {
  await pool.query(
    `UPDATE gallery_publishes
        SET status = 'failed', failure_code = $2, failure_detail = $3
      WHERE id = $1`,
    [args.publishId, firstFailureCode(args.rejections), JSON.stringify(args.rejections)],
  );
}

/**
 * Flip the public pointer. Only a `ready` publish for this exact item may
 * become active — the reviewer inspects the frozen copy, approval just
 * points at it.
 */
export async function activateGalleryPublish(
  pool: PgPool,
  args: { galleryItemId: string; publishId: string },
): Promise<{ activated: boolean }> {
  // One statement: the SELECT is the "only a ready publish for this exact item"
  // guard, expressed as a WHERE EXISTS so no other writer can flip the row
  // between check and update. `previous_publish_id` captures the outgoing
  // pointer in the same write, which is what makes rollback a pointer change.
  // Re-activating the already-active publish is a no-op rather than a step that
  // overwrites the rollback target with itself.
  const { rowCount } = await pool.query(
    `UPDATE gallery_items gi
        SET previous_publish_id = gi.active_publish_id,
            active_publish_id = $2
      WHERE gi.id = $1
        AND gi.active_publish_id IS DISTINCT FROM $2
        AND EXISTS (
          SELECT 1 FROM gallery_publishes gp
           WHERE gp.id = $2 AND gp.gallery_item_id = $1 AND gp.status = 'ready'
        )`,
    [args.galleryItemId, args.publishId],
  );
  return { activated: (rowCount ?? 0) > 0 };
}

/**
 * Undo the last activation by restoring `previous_publish_id`. The migration's
 * promise is "every activation is reversible by pointer" — this is that
 * reversal, and it deletes no frozen bytes, so the evidence survives a rollback.
 * Returns the pointer it restored to (null means "back to no frozen copy",
 * i.e. the item falls back to its thumbnail card).
 */
export async function rollbackGalleryPublish(
  pool: PgPool,
  args: { galleryItemId: string; expectedActivePublishId: string },
): Promise<{ rolledBack: boolean; activePublishId: string | null }> {
  const { rows } = await pool.query<{ active_publish_id: string | null }>(
    `UPDATE gallery_items gi
        SET active_publish_id = gi.previous_publish_id,
            previous_publish_id = gi.active_publish_id
      WHERE gi.id = $1
        AND gi.active_publish_id = $2
        AND gi.active_publish_id IS DISTINCT FROM gi.previous_publish_id
      RETURNING gi.active_publish_id`,
    [args.galleryItemId, args.expectedActivePublishId],
  );
  const row = rows[0];
  if (!row) return { rolledBack: false, activePublishId: null };
  return { rolledBack: true, activePublishId: row.active_publish_id };
}

/**
 * Record that an item can never be frozen (no resolvable source, or the
 * source is missing originals it references) — distinct from "not migrated
 * yet" (both `active_publish_id` and `unrecoverable_reason` null). Never
 * overwrites an existing `active_publish_id`.
 */
export async function markGalleryItemUnrecoverable(
  pool: PgPool,
  args: { galleryItemId: string; reason: string },
): Promise<void> {
  await pool.query(`UPDATE gallery_items SET unrecoverable_reason = $2 WHERE id = $1 AND active_publish_id IS NULL`, [
    args.galleryItemId,
    args.reason,
  ]);
}

export interface GalleryMigrationReportRow {
  id: string;
  title: string | null;
  status: string;
  thumbnailUrl: string | null;
  runId: string | null;
  submittedUrl: string | null;
  activePublishId: string | null;
  previousPublishId: string | null;
  unrecoverableReason: string | null;
  latestReadyPublishId: string | null;
  latestReadyManifestHash: string | null;
  latestReadyEntryPath: string | null;
}

/**
 * Every item the migration pass covers, migrated or not, with its current
 * freeze state. Deliberately covers migrated items too: the
 * admin report has to show what already happened (so an activation can be
 * rolled back and a candidate can be compared), not only what is left to do.
 */
export async function listGalleryMigrationReport(
  pool: PgPool,
  galleryItemId?: string,
): Promise<GalleryMigrationReportRow[]> {
  const { rows } = await pool.query<{
    id: string;
    title: string | null;
    status: string;
    thumbnail_url: string | null;
    run_id: string | null;
    submitted_url: string | null;
    active_publish_id: string | null;
    previous_publish_id: string | null;
    unrecoverable_reason: string | null;
    latest_ready_publish_id: string | null;
    latest_ready_manifest_hash: string | null;
    latest_ready_entry_path: string | null;
  }>(
    `SELECT gi.id, gi.title, gi.status, gi.thumbnail_url, gi.run_id, gi.submitted_url,
            gi.active_publish_id, gi.previous_publish_id, gi.unrecoverable_reason,
            ready.id AS latest_ready_publish_id,
            ready.manifest_hash AS latest_ready_manifest_hash,
            ready.entry_path AS latest_ready_entry_path
       FROM gallery_items gi
       LEFT JOIN LATERAL (
         SELECT gp.id, gp.manifest_hash, gp.entry_path
           FROM gallery_publishes gp
          WHERE gp.gallery_item_id = gi.id AND gp.status = 'ready'
          ORDER BY gp.seq DESC
          LIMIT 1
       ) ready ON TRUE
      WHERE gi.status IN ('approved', 'pending')
        AND ($1::uuid IS NULL OR gi.id = $1)
      ORDER BY gi.created_at ASC`,
    [galleryItemId ?? null],
  );
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    status: row.status,
    thumbnailUrl: row.thumbnail_url,
    runId: row.run_id,
    submittedUrl: row.submitted_url,
    activePublishId: row.active_publish_id,
    previousPublishId: row.previous_publish_id,
    unrecoverableReason: row.unrecoverable_reason,
    latestReadyPublishId: row.latest_ready_publish_id,
    latestReadyManifestHash: row.latest_ready_manifest_hash,
    latestReadyEntryPath: row.latest_ready_entry_path,
  }));
}

/** The most recent `ready` publish for an item, if any — what approval activates. */
export async function findLatestReadyGalleryPublish(
  pool: PgPool,
  galleryItemId: string,
): Promise<{ id: string } | null> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM gallery_publishes
      WHERE gallery_item_id = $1 AND status = 'ready'
      ORDER BY seq DESC
      LIMIT 1`,
    [galleryItemId],
  );
  return rows[0] ?? null;
}

/** An item's currently-active publish (the one the public route serves), if any. */
export async function findActiveGalleryPublish(
  pool: PgPool,
  galleryItemId: string,
): Promise<{ id: string; bundleDigest: string; entryPath: string } | null> {
  const { rows } = await pool.query<{ id: string; manifest_hash: string | null; entry_path: string }>(
    `SELECT gp.id, gp.manifest_hash, gp.entry_path
       FROM gallery_items gi
       JOIN gallery_publishes gp ON gp.id = gi.active_publish_id
      WHERE gi.id = $1`,
    [galleryItemId],
  );
  const row = rows[0];
  if (!row?.manifest_hash) return null;
  return { id: row.id, bundleDigest: row.manifest_hash, entryPath: row.entry_path };
}
