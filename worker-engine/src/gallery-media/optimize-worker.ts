import type { GalleryStorage } from "@/api/routes/gallery-upload.ts";
import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";
import { getStorageDriver } from "@/storage/index.ts";
import {
  optimizeTrendMediaColumn,
  TREND_MEDIA_COLUMNS,
  type TrendMediaColumn,
  type TrendMediaColumnResult,
} from "./backfill.ts";
import { optimizeSkillCover } from "./skill-cover-optimizer.ts";

const log = createLogger("gallery-media-optimize-worker");

/** A job that fails this many claims stays `failed`; its original keeps serving. */
export const GALLERY_MEDIA_OPTIMIZE_MAX_ATTEMPTS = 3;
/**
 * Longer than the slowest bounded run (5 min transcode plus probe, read and
 * write of a 100 MB upload), so a live job is never reclaimed; a crashed
 * worker's job is picked up again once its lease runs out.
 */
export const GALLERY_MEDIA_OPTIMIZE_LEASE_SECONDS = 15 * 60;
const GALLERY_MEDIA_OPTIMIZE_ERROR_MAX_CHARS = 500;

/** Whose file a job optimizes: one trend column, or one skill's video cover (migration 360). */
export type GalleryMediaOptimizeTarget =
  | { itemId: string; skillId: null; column: TrendMediaColumn }
  | { itemId: null; skillId: string; column: "cover_url" };

export type GalleryMediaOptimizeJob = GalleryMediaOptimizeTarget & {
  id: string;
  sourceUrl: string;
  /** Claim count including this one; it fences every settle to this claim. */
  attempts: number;
};

/**
 * One file's web copy; `optimizeTrendMediaColumn` or `optimizeSkillCover` by
 * default. A throw is a retryable failure; `signal` aborts at shutdown and the
 * job goes back to the queue.
 */
export type GalleryMediaOptimizeProcessor = (
  input: GalleryMediaOptimizeTarget & { sourceUrl: string; signal: AbortSignal },
) => Promise<TrendMediaColumnResult>;

/** The table CHECKs admit only these owner/column pairs; anything else is schema drift we refuse to process. */
function optimizeTarget(row: {
  id: string;
  gallery_item_id: string | null;
  skill_id?: string | null;
  media_column: string;
}): GalleryMediaOptimizeTarget {
  if (row.skill_id && !row.gallery_item_id && row.media_column === "cover_url") {
    return { itemId: null, skillId: row.skill_id, column: "cover_url" };
  }
  const column = TREND_MEDIA_COLUMNS.find((candidate) => candidate === row.media_column);
  if (row.gallery_item_id && !row.skill_id && column) {
    return { itemId: row.gallery_item_id, skillId: null, column };
  }
  throw new Error(`gallery media job ${row.id} names an unknown owner or column`);
}

/** Oldest pending job, or a running one whose worker died before its lease ran out. */
async function claimNextGalleryMediaOptimizeJob(pool: Pick<PgPool, "query">): Promise<GalleryMediaOptimizeJob | null> {
  const result = await pool.query<{
    id: string;
    gallery_item_id: string | null;
    skill_id: string | null;
    media_column: string;
    source_url: string;
    attempts: number;
  }>(
    `UPDATE gallery_media_optimize_jobs
        SET status = 'running', attempts = attempts + 1,
            lease_until = NOW() + make_interval(secs => $1), updated_at = NOW()
      WHERE id = (
              SELECT id FROM gallery_media_optimize_jobs
               WHERE status = 'pending'
                  OR (status = 'running' AND lease_until < NOW() AND attempts < $2)
               ORDER BY created_at, id
               FOR UPDATE SKIP LOCKED
               LIMIT 1
            )
      RETURNING id::text, gallery_item_id::text, skill_id::text, media_column, source_url, attempts`,
    [GALLERY_MEDIA_OPTIMIZE_LEASE_SECONDS, GALLERY_MEDIA_OPTIMIZE_MAX_ATTEMPTS],
  );
  const row = result.rows[0];
  if (!row) return null;
  return { ...optimizeTarget(row), id: row.id, sourceUrl: row.source_url, attempts: row.attempts };
}

/** A job whose worker died on its last allowed attempt is not retried again. */
async function failExhaustedGalleryMediaOptimizeLeases(pool: Pick<PgPool, "query">): Promise<number> {
  const result = await pool.query(
    `UPDATE gallery_media_optimize_jobs
        SET status = 'failed', lease_until = NULL, last_error = 'lease_expired', updated_at = NOW()
      WHERE status = 'running' AND lease_until < NOW() AND attempts >= $1`,
    [GALLERY_MEDIA_OPTIMIZE_MAX_ATTEMPTS],
  );
  return result.rowCount ?? 0;
}

async function settleGalleryMediaOptimizeJob(
  pool: Pick<PgPool, "query">,
  job: GalleryMediaOptimizeJob,
  status: "done" | "skipped" | "pending" | "failed",
  error: string | null,
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE gallery_media_optimize_jobs
        SET status = $3, lease_until = NULL, last_error = $4, updated_at = NOW()
      WHERE id = $1 AND status = 'running' AND attempts = $2`,
    [job.id, job.attempts, status, error?.slice(0, GALLERY_MEDIA_OPTIMIZE_ERROR_MAX_CHARS) ?? null],
  );
  return (result.rowCount ?? 0) > 0;
}

/** A job cut short by shutdown goes back to pending without spending the attempt. */
async function releaseGalleryMediaOptimizeJob(pool: Pick<PgPool, "query">, job: GalleryMediaOptimizeJob) {
  const result = await pool.query(
    `UPDATE gallery_media_optimize_jobs
        SET status = 'pending', attempts = attempts - 1, lease_until = NULL, updated_at = NOW()
      WHERE id = $1 AND status = 'running' AND attempts = $2`,
    [job.id, job.attempts],
  );
  return (result.rowCount ?? 0) > 0;
}

type GalleryMediaOptimizeTickResult = "idle" | "done" | "skipped" | "retry" | "failed" | "lost_lease" | "released";

/** Claim one job, optimize that one file, and record what happened. */
export async function runNextGalleryMediaOptimization(args: {
  pool: Pick<PgPool, "query">;
  processJob: GalleryMediaOptimizeProcessor;
  signal?: AbortSignal;
}): Promise<GalleryMediaOptimizeTickResult> {
  const signal = args.signal ?? new AbortController().signal;
  await failExhaustedGalleryMediaOptimizeLeases(args.pool);
  const job = await claimNextGalleryMediaOptimizeJob(args.pool);
  if (!job) return "idle";
  const context = {
    jobId: job.id,
    itemId: job.itemId,
    skillId: job.skillId,
    column: job.column,
    attempt: job.attempts,
  };
  let status: "done" | "skipped" | "pending" | "failed";
  let error: string | null = null;
  try {
    const { id: _id, attempts: _attempts, ...target } = job;
    const result = await args.processJob({ ...target, signal });
    status = result.outcome === "optimized" || result.outcome === "already_optimized" ? "done" : "skipped";
    log.info("gallery media optimized", { ...context, outcome: result.outcome, poster: Boolean(result.posterUrl) });
  } catch (cause) {
    if (signal.aborted) {
      log.info("gallery media optimization aborted by shutdown; job released", context);
      return (await releaseGalleryMediaOptimizeJob(args.pool, job)) ? "released" : "lost_lease";
    }
    error = cause instanceof Error ? cause.message : "unknown_error";
    status = job.attempts >= GALLERY_MEDIA_OPTIMIZE_MAX_ATTEMPTS ? "failed" : "pending";
    log.warn("gallery media optimization failed", { ...context, error: error.slice(0, 200), next: status });
  }
  if (!(await settleGalleryMediaOptimizeJob(args.pool, job, status, error))) {
    log.warn("gallery media job lease was lost before settling", context);
    return "lost_lease";
  }
  return status === "pending" ? "retry" : status;
}

export interface GalleryMediaOptimizeWorkerHandle {
  start(): void;
  stop(): Promise<void>;
  tick(): Promise<void>;
}

/**
 * One job at a time per worker process, so transcoding never competes with
 * agent turns for more than one ffmpeg. Ticks never overlap and never throw.
 */
export function createGalleryMediaOptimizeWorker(args: {
  pool: PgPool;
  storage?: GalleryStorage;
  processJob?: GalleryMediaOptimizeProcessor;
  intervalMs?: number;
}): GalleryMediaOptimizeWorkerHandle {
  const processJob: GalleryMediaOptimizeProcessor =
    args.processJob ??
    ((input) => {
      const deps = { pool: args.pool, storage: args.storage ?? getStorageDriver() };
      if (input.skillId !== null) return optimizeSkillCover(deps, { ...input, skillId: input.skillId });
      return optimizeTrendMediaColumn(deps, input);
    });
  let timer: ReturnType<typeof setInterval> | null = null;
  let running: Promise<void> | null = null;
  let stopping = false;
  const shutdown = new AbortController();

  async function tick(): Promise<void> {
    if (stopping || running) return;
    running = runNextGalleryMediaOptimization({ pool: args.pool, processJob, signal: shutdown.signal })
      .then(() => undefined)
      .catch((error) => log.error("gallery media optimize tick failed", { error: String(error).slice(0, 200) }))
      .finally(() => {
        running = null;
      });
    await running;
  }

  return {
    start() {
      if (timer || stopping) return;
      timer = setInterval(() => void tick(), args.intervalMs ?? 5_000);
      timer.unref();
      void tick();
    },
    /** Kills an in-flight encode instead of waiting it out; the job returns to the queue. */
    async stop() {
      stopping = true;
      if (timer) clearInterval(timer);
      timer = null;
      shutdown.abort();
      await running;
    },
    tick,
  };
}
