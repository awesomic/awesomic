/**
 * Orphan-imports sweep — Feature 08, PR2 D9.
 *
 * The 3-phase code-folder upload (POST init → PUT bytes → POST complete)
 * and the async web-grab capture both create rows in `imports` with
 * `status='pending'`. If the user closes the tab between init and
 * complete, or the capture pipeline is killed mid-flight (process kill,
 * OOM), the row stays pending forever and the blob dir leaks. This
 * sweep is the cleanup loop.
 *
 * Behaviour:
 *   - DELETE every `imports` row where `status='pending'` AND
 *     `created_at < NOW() - cutoff`. Cascade does NOT trigger blob
 *     cleanup (the route's DELETE handler does that), so we
 *     `rm -rf _imports/{id}/` for each deleted id ourselves.
 *   - Default cutoff: 2h, mirroring `routes/files.ts` PENDING_TTL_MS.
 *   - Sweep cadence: 5 min when `start()`'d. The window is generous
 *     enough that a sweep never fires mid-upload; if it does, the
 *     racing PUT bytes get ENOENT and the client sees a clean 4xx,
 *     not silent corruption.
 *
 * Idempotent — safe to run on a clean table (returns deleted=0).
 *
 * Not wired into main.ts in this commit. Wire-up is a one-liner the
 * deploy-time integrator can add to `main.ts.runEngine` next to
 * dead-session-gc.start(). Keeps the helper's lifecycle decoupled from
 * the rest of the engine boot.
 */

import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import { ARTIFACT_PATHS } from "@/shared/artifact-paths.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("orphan-imports-sweep");

const IMPORTS_ROOT = resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR, ARTIFACT_PATHS.IMPORTS_DIR);

const DEFAULT_CUTOFF_MS = 2 * 60 * 60 * 1000; // 2h
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000; // 5 min

export interface OrphanSweepOptions {
  /** Pending rows older than this get swept. Default 2h. */
  cutoffMs?: number;
}

export interface OrphanSweepResult {
  /** Count of rows deleted from the imports table. */
  deleted: number;
  /** Count of blob directories successfully removed. */
  blobsRemoved: number;
}

/**
 * Run a single sweep pass. Returns counts so callers / tests can assert.
 */
export async function sweepOrphanImports(pool: PgPool, options: OrphanSweepOptions = {}): Promise<OrphanSweepResult> {
  const cutoffMs = options.cutoffMs ?? DEFAULT_CUTOFF_MS;

  const result = await pool.query<{ id: string }>(
    `DELETE FROM imports
       WHERE status = 'pending'
         AND created_at < NOW() - INTERVAL '1 millisecond' * $1
     RETURNING id`,
    [cutoffMs],
  );

  let blobsRemoved = 0;
  for (const row of result.rows) {
    const dir = resolve(join(IMPORTS_ROOT, row.id));
    try {
      await rm(dir, { recursive: true, force: true });
      blobsRemoved++;
    } catch (err) {
      // rm with `force: true` swallows ENOENT, so any error here is real
      // (permissions, filesystem corruption). Log and continue — we'd
      // rather lose a blob than block the rest of the sweep.
      log.warn("orphan blob cleanup failed", {
        import_id: row.id,
        dir,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (result.rowCount && result.rowCount > 0) {
    log.info("orphan imports swept", {
      deleted: result.rowCount,
      blobs_removed: blobsRemoved,
      cutoff_ms: cutoffMs,
    });
  }

  return { deleted: result.rowCount ?? 0, blobsRemoved };
}

export interface OrphanSweepDaemon {
  start(): void;
  stop(): void;
}

/**
 * Long-running daemon — call once at engine boot. Exposed so the integrator
 * can wire it next to `dead-session-gc.start()` without coupling either.
 */
export function createOrphanSweepDaemon(
  pool: PgPool,
  options: OrphanSweepOptions & { intervalMs?: number } = {},
): OrphanSweepDaemon {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  let timer: ReturnType<typeof setInterval> | null = null;

  async function tick(): Promise<void> {
    try {
      await sweepOrphanImports(pool, options);
    } catch (err) {
      log.error("orphan sweep tick failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    start(): void {
      if (timer) return;
      log.info("started", { interval_ms: intervalMs, cutoff_ms: options.cutoffMs ?? DEFAULT_CUTOFF_MS });
      timer = setInterval(() => {
        void tick();
      }, intervalMs);
      timer.unref();
    },
    stop(): void {
      if (timer) {
        clearInterval(timer);
        timer = null;
        log.info("stopped");
      }
    },
  };
}
