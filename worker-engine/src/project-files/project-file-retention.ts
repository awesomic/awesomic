import { authorizeWorkspaceSyncProjection } from "@/agent/workspace-sync-admission.ts";
import type { PgPool } from "@/db/pool.ts";
import { PROJECT_FILE_TOMBSTONE_RETENTION_DAYS } from "@/project-files/project-file-tombstone.ts";
import { queueUploadCleanupForFile } from "@/project-files/upload-chunks.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { fenceLogDue } from "@/workspace-rollout/fence-deferred-log.ts";
import { WORKSPACE_ROLLOUT_FENCE_PROJECTOR_CLAIM_EXCLUSION_SQL } from "@/workspace-rollout/workspace-project-rollout-state.ts";

const log = createLogger("project-file-retention");
const DEFAULT_GC_BATCH_SIZE = 50;
const MAX_GC_BATCH_SIZE = 200;
const STALE_CLAIM_MINUTES = 15;
// Last time this process reported the fence-deferred tombstone population —
// see reportFenceDeferredTombstones. Module-scoped rather than per-instance
// because the sweep is a bare function driven by one API timer, not an object.
let fenceDeferredLoggedAtMs: number | null = null;

export interface ProjectFileRetentionResult {
  claimed: number;
  purged: number;
  failed: number;
}

interface ClaimedTombstone {
  id: string;
  purge_started_at: string;
}

/**
 * The API retention timer is the sole scheduler path. Row locks make overlapping
 * runs harmless, and a stale claim is retried after a crash. Restore rejects
 * claimed rows, so storage deletion can never race a successful restore.
 *
 * The sweep writes as the canonical projector (authorizeWorkspaceSyncProjection),
 * like the Files API's own lifecycle writes: it is the only path that ever
 * purges a deleted file, so without that a project that finished its
 * workspace-model rollout (`enabled`) kept its expired tombstones forever.
 */
export async function runProjectFileTombstoneGc(
  pool: PgPool,
  storage: StorageDriver,
  input: { batchSize?: number } = {},
): Promise<ProjectFileRetentionResult> {
  const batchSize = Math.min(MAX_GC_BATCH_SIZE, Math.max(1, input.batchSize ?? DEFAULT_GC_BATCH_SIZE));
  const claimed = await claimExpiredTombstones(pool, batchSize);
  await reportFenceDeferredTombstones(pool);
  let purged = 0;
  let failed = 0;
  for (const tombstone of claimed) {
    try {
      await purgeClaimedTombstone(pool, storage, tombstone);
      purged += 1;
    } catch (error) {
      failed += 1;
      log.warn("project-file tombstone purge failed; stale claim will retry", {
        fileId: tombstone.id,
        error: String(error),
      });
    }
  }
  await pool
    .query(
      `DELETE FROM project_file_mutation_operations
        WHERE expires_at < NOW() - INTERVAL '1 day'
           OR consumed_at < NOW() - INTERVAL '1 day'`,
    )
    .catch((error) => log.warn("project-file mutation receipt cleanup failed", { error: String(error) }));
  return { claimed: claimed.length, purged, failed };
}

/**
 * Report the expired tombstones the claim exclusion is deferring.
 *
 * The exclusion keeps one fenced project from blocking the whole GC batch
 * (issue #2203), but the rows it steps over then purge never and say nothing
 * — a quieter version of the outage it fixed. This names that population
 * instead, throttled by the same predicate fig-parse's worker uses so one
 * fence condition is never narrated at two cadences. `oldest_deleted_at`
 * separates a project mid-rollout from one stuck fenced.
 *
 * Strictly observability: it changes nothing about what is claimable, and a
 * failed count is logged and dropped so the sweep still returns its result.
 */
async function reportFenceDeferredTombstones(pool: PgPool): Promise<void> {
  const nowMs = Date.now();
  if (!fenceLogDue(fenceDeferredLoggedAtMs, nowMs)) return;
  // Stamped before the await so a slow or failing count cannot re-arm the
  // report on the next pass. Counts only what the trigger still refuses to the
  // projector — mid-rollout, `failed`, and a migrated project held in
  // `applied`; an enabled project is claimable now.
  fenceDeferredLoggedAtMs = nowMs;
  try {
    // Negates the exact fragment the claim excludes with, so the report and
    // the claim can only ever describe the same population.
    const counted = await pool.query<{ files: number; projects: number; oldest_deleted_at: string | null }>(
      `SELECT COUNT(*)::int AS files,
              COUNT(DISTINCT f.project_id)::int AS projects,
              MIN(f.deleted_at)::text AS oldest_deleted_at
         FROM project_files f
         LEFT JOIN project_workspace_rollout_state s ON s.project_id = f.project_id
        WHERE f.deleted_at <= NOW() - ($1::integer * INTERVAL '1 day')
          AND NOT ${WORKSPACE_ROLLOUT_FENCE_PROJECTOR_CLAIM_EXCLUSION_SQL}`,
      [PROJECT_FILE_TOMBSTONE_RETENTION_DAYS],
    );
    const row = counted.rows[0];
    if (!row || Number(row.files) === 0) return;
    log.warn("project-file tombstones deferred by workspace rollout fence", {
      deferred_files: Number(row.files),
      deferred_projects: Number(row.projects),
      oldest_deleted_at: row.oldest_deleted_at,
    });
  } catch (error) {
    log.warn("project-file tombstone fence-deferred count failed", { error: String(error) });
  }
}

async function claimExpiredTombstones(pool: PgPool, batchSize: number): Promise<ClaimedTombstone[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await authorizeWorkspaceSyncProjection(client);
    // Sibling fix to fig-parse's claimNext (issue #2203): this selects up to
    // MAX_GC_BATCH_SIZE rows and UPDATEs them all in the single statement
    // below, in the same transaction. Without the exclusion, one fenced
    // project's row in the batch made the fence trigger abort the whole
    // UPDATE, and since the same oldest-first batch is reselected every GC
    // tick, that one fenced row blocked tombstone purge for every other
    // tenant in the batch forever. Excluding it here (re-evaluated at claim
    // time, same transaction as the UPDATE) keeps the sweep draining around
    // it instead.
    const selected = await client.query<ClaimedTombstone>(
      `SELECT f.id::text
         FROM project_files f
         LEFT JOIN project_workspace_rollout_state s ON s.project_id = f.project_id
        WHERE f.deleted_at <= NOW() - ($1::integer * INTERVAL '1 day')
          AND (f.purge_started_at IS NULL OR f.purge_started_at < NOW() - ($2::integer * INTERVAL '1 minute'))
          AND ${WORKSPACE_ROLLOUT_FENCE_PROJECTOR_CLAIM_EXCLUSION_SQL}
        ORDER BY f.deleted_at ASC, f.id ASC
        FOR UPDATE OF f SKIP LOCKED
        LIMIT $3`,
      [PROJECT_FILE_TOMBSTONE_RETENTION_DAYS, STALE_CLAIM_MINUTES, batchSize],
    );
    if (selected.rows.length > 0) {
      const updated = await client.query<ClaimedTombstone>(
        `UPDATE project_files
            SET purge_started_at = NOW()
          WHERE id = ANY($1::uuid[])
          RETURNING id::text, purge_started_at::text`,
        [selected.rows.map((row) => row.id)],
      );
      await client.query("COMMIT");
      return updated.rows;
    }
    await client.query("COMMIT");
    return [];
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function purgeClaimedTombstone(pool: PgPool, storage: StorageDriver, claim: ClaimedTombstone): Promise<void> {
  // Keep the session-owned cleanup manifest reachable across hard deletion.
  await queueUploadCleanupForFile(pool, claim.id);
  const paths = await pool.query<{ storage_path: string }>(
    `SELECT DISTINCT victim.storage_path
       FROM project_file_versions victim
      WHERE victim.file_id = $1
        AND victim.storage_path IS NOT NULL
        AND NOT EXISTS (
          SELECT 1
            FROM project_file_versions shared
           WHERE shared.storage_path = victim.storage_path
             AND shared.file_id <> victim.file_id
        )`,
    [claim.id],
  );
  for (const row of paths.rows) await storage.delete(row.storage_path);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await authorizeWorkspaceSyncProjection(client);
    const deleted = await client.query<{ id: string }>(
      `DELETE FROM project_files
        WHERE id = $1
          AND deleted_at <= NOW() - ($2::integer * INTERVAL '1 day')
          AND purge_started_at::text = $3
        RETURNING id::text`,
      [claim.id, PROJECT_FILE_TOMBSTONE_RETENTION_DAYS, claim.purge_started_at],
    );
    if (!deleted.rows[0]) throw new Error("tombstone claim changed before hard deletion");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
