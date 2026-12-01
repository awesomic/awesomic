import type { PoolClient } from "pg";
import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";

const log = createLogger("video-storage-cleanup");

const CLEANUP_LEASE_SECONDS = 60;
const RETRY_BASE_DELAY_MS = 5_000;
const RETRY_MAX_DELAY_MS = 60 * 60 * 1_000;
const MAX_DRAIN_LIMIT = 16;
const MAX_LAST_ERROR_LENGTH = 2_000;
const CLEANUP_PATH_LOCK_PREFIX = "video-storage-cleanup:";

/**
 * The durable outbox is shared by any user-owned blob that is first written to
 * object storage and only becomes authoritative after a database commit.  The
 * historical video-prefixed exports remain for callers that have not migrated.
 * Gallery uploads use the neutral aliases below.
 */
export type StorageCleanupJob = ClaimedCleanupJob;

interface ClaimedCleanupJob {
  id: string;
  storage_path: string;
  attempts: number;
}

export interface VideoStorageCleanupResult {
  claimed: number;
  deleted: number;
  /** Cleanup rows retired because the blob is now an authoritative asset. */
  retired: number;
  retried: number;
}

export type StorageCleanupResult = VideoStorageCleanupResult;

export function videoStorageCleanupRetryDelayMs(attempts: number): number {
  const exponent = Math.max(0, Math.floor(attempts) - 1);
  return Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** Math.min(exponent, 30));
}

/**
 * Serialize blob deletion against every transaction that makes the same path
 * authoritative. The lock must be held from the final reference check through
 * the storage mutation (or asset commit), otherwise cleanup can delete bytes
 * immediately after another transaction claims them.
 */
export async function lockVideoStorageCleanupPath(
  client: Pick<PoolClient, "query">,
  storagePath: string,
): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [
    `${CLEANUP_PATH_LOCK_PREFIX}${storagePath}`,
  ]);
}

/** Lock a storage key while checking/committing its authoritative reference. */
export const lockStorageCleanupPath = lockVideoStorageCleanupPath;

/**
 * Make a storage key authoritative again inside the caller's transaction: hold
 * the cleanup path lock until commit and cancel any pending deletion of it.
 * Used when a write points a URL back at an existing file (an admin restoring
 * an original inside the media optimizer's 24 h rollback window), so the drain
 * can never delete bytes the committing row now references.
 */
export async function claimStorageCleanupPath(client: Pick<PoolClient, "query">, storagePath: string): Promise<void> {
  await lockVideoStorageCleanupPath(client, storagePath);
  await client.query(`DELETE FROM video_storage_cleanup_jobs WHERE storage_path = $1`, [storagePath]);
}

/**
 * Enqueue known storage keys inside the caller's transaction. `delaySeconds`
 * holds the deletion back (a rollback window); the drain still re-checks the
 * key is unreferenced when it comes due.
 */
export async function enqueueVideoStorageCleanup(
  client: Pick<PoolClient, "query">,
  storagePaths: readonly string[],
  options: { delaySeconds?: number } = {},
): Promise<number> {
  const uniquePaths = [...new Set(storagePaths.filter((path) => path.length > 0))];
  if (uniquePaths.length === 0) return 0;
  const inserted = await client.query(
    `INSERT INTO video_storage_cleanup_jobs (storage_path, next_attempt_at)
     SELECT path, NOW() + make_interval(secs => $2) FROM unnest($1::text[]) AS path
     ON CONFLICT (storage_path) DO NOTHING`,
    [uniquePaths, Math.max(0, options.delaySeconds ?? 0)],
  );
  return inserted.rowCount ?? 0;
}

/** Enqueue storage keys in the caller's transaction; idempotent by key. */
export const enqueueStorageCleanup = enqueueVideoStorageCleanup;

async function claimNextVideoStorageCleanup(pool: PgPool): Promise<ClaimedCleanupJob | null> {
  const claimed = await pool.query<ClaimedCleanupJob>(
    `WITH next AS (
       SELECT id
         FROM video_storage_cleanup_jobs
        WHERE next_attempt_at <= NOW()
          AND (lease_expires_at IS NULL OR lease_expires_at < NOW())
        ORDER BY next_attempt_at ASC, created_at ASC, id ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
     )
     UPDATE video_storage_cleanup_jobs cleanup
        SET attempts = cleanup.attempts + 1,
            lease_expires_at = NOW() + make_interval(secs => $1),
            updated_at = NOW()
       FROM next
      WHERE cleanup.id = next.id
     RETURNING cleanup.id, cleanup.storage_path, cleanup.attempts`,
    [CLEANUP_LEASE_SECONDS],
  );
  return claimed.rows[0] ?? null;
}

async function scheduleVideoStorageCleanupRetry(
  queryable: Pick<PoolClient, "query">,
  job: ClaimedCleanupJob,
  error: unknown,
): Promise<void> {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, MAX_LAST_ERROR_LENGTH);
  const delaySeconds = videoStorageCleanupRetryDelayMs(job.attempts) / 1_000;
  await queryable.query(
    `UPDATE video_storage_cleanup_jobs
        SET last_error = $2,
            next_attempt_at = NOW() + make_interval(secs => $3),
            lease_expires_at = NULL,
            updated_at = NOW()
      WHERE id = $1
        AND attempts = $4`,
    [job.id, message, delaySeconds, job.attempts],
  );
  log.warn("video storage cleanup deferred", {
    cleanup_job_id: job.id,
    storage_path: job.storage_path,
    attempts: job.attempts,
    retry_delay_seconds: delaySeconds,
    error: message,
  });
}

async function processClaimedVideoStorageCleanup(
  pool: PgPool,
  driver: StorageDriver,
  job: ClaimedCleanupJob,
): Promise<"deleted" | "retired" | "retried"> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockVideoStorageCleanupPath(client, job.storage_path);
    // Keep this predicate strict: only the server-derived gallery upload URL
    // grammar maps to gallery/trends/{itemId}/{mediaId}.{ext}. Arbitrary URLs
    // must never make an object appear authoritative. All three upload columns
    // count, so an original pointed back into a still or clip slot during the
    // media optimizer's rollback window is never deleted. Upload URLs are
    // case-insensitive (`parseGalleryUploadUrl`), so compare them lowercased.
    const referenced = await client.query(
      `SELECT 1
         FROM video_assets
        WHERE storage_path = $1
       UNION ALL
       SELECT 1
         FROM gallery_items gi
        CROSS JOIN LATERAL (VALUES (gi.submitted_url), (gi.thumbnail_url), (gi.motion_url)) AS upload(url)
        WHERE lower(upload.url) ~ '^/trends/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/uploads/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.(jpg|jpeg|png|gif|webp|mp4|webm|mov)$'
          AND regexp_replace(lower(upload.url),
                '^/trends/([0-9a-f-]+)/uploads/([0-9a-f-]+)\\.(jpg|jpeg|png|gif|webp|mp4|webm|mov)$',
                'gallery/trends/\\1/\\2.\\3') = $1
        LIMIT 1`,
      [job.storage_path],
    );
    if (referenced.rows.length > 0) {
      // The asset row is authoritative ownership. Never delete its blob and do
      // not retry the obsolete orphan-cleanup intent forever. The attempts
      // predicate keeps retirement lease-safe and makes existing incident rows
      // (including high-attempt rows) self-heal on their next drain.
      await client.query(`DELETE FROM video_storage_cleanup_jobs WHERE id = $1 AND attempts = $2`, [
        job.id,
        job.attempts,
      ]);
      await client.query("COMMIT");
      return "retired";
    }
    await driver.delete(job.storage_path);
    await client.query(`DELETE FROM video_storage_cleanup_jobs WHERE id = $1 AND attempts = $2`, [
      job.id,
      job.attempts,
    ]);
    await client.query("COMMIT");
    return "deleted";
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    await scheduleVideoStorageCleanupRetry(client, job, error);
    return "retried";
  } finally {
    client.release();
  }
}

/** Claim and immediately process a bounded number of due cleanup jobs. */
export async function drainVideoStorageCleanup(args: {
  pool: PgPool;
  driver: StorageDriver;
  limit?: number;
}): Promise<VideoStorageCleanupResult> {
  const limit = Math.min(MAX_DRAIN_LIMIT, Math.max(1, Math.floor(args.limit ?? 1)));
  const result: VideoStorageCleanupResult = { claimed: 0, deleted: 0, retired: 0, retried: 0 };
  for (let index = 0; index < limit; index += 1) {
    const job = await claimNextVideoStorageCleanup(args.pool);
    if (!job) break;
    result.claimed += 1;
    const outcome = await processClaimedVideoStorageCleanup(args.pool, args.driver, job);
    result[outcome] += 1;
  }
  return result;
}

/** Claim and process generic storage cleanup (video and Trend upload blobs). */
export const drainStorageCleanup = drainVideoStorageCleanup;
