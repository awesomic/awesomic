/**
 * Queue recovery every live worker runs, at boot and then periodically.
 *
 * During a release the new worker boots while the old one still drains, so a
 * job the draining worker leaves behind (a handoff it never released, or a turn
 * it was running when it died) would otherwise wait for a boot that never comes
 * and block that chat. The recovery is lock-aware: a job any live process owns
 * is left alone (see job-ownership-lock.ts and recoverStaleEntries).
 */
import type { PgPool } from "@/db/pool.ts";
import { isJobOwned } from "./job-ownership-lock.ts";
import type { QueueManager } from "./queue-manager.ts";

export const STALE_QUEUE_RECOVERY_INTERVAL_MS = 60_000;

/** Requeue running jobs no live process owns, drop finished ones, release stranded handoffs. */
export function recoverStaleQueueEntries(
  queue: Pick<QueueManager, "recoverStaleEntries">,
  db: Pick<PgPool, "query">,
): Promise<number> {
  return queue.recoverStaleEntries(
    // v2 sessions (run_id = session id) and v1 runs share the queue.
    async (runId) => {
      const r = await db.query(
        `SELECT EXISTS(SELECT 1 FROM agent_sessions WHERE id = $1 AND status = 'running')
             OR EXISTS(SELECT 1 FROM runs WHERE id = $1 AND status IN ('running','queued','accepted')) AS is_running`,
        [runId],
      );
      return r.rows[0]?.is_running === true;
    },
    { requeueRunning: true, isOwned: (jobId) => isJobOwned(db, jobId) },
  );
}

/** Run `recover` every `intervalMs`, never two at once; `stop` ends the schedule. */
export function startStaleQueueRecovery(
  recover: () => Promise<unknown>,
  log: { error(message: string, context?: Record<string, unknown>): void },
  intervalMs: number = STALE_QUEUE_RECOVERY_INTERVAL_MS,
): { stop(): void } {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    recover()
      .catch((error: unknown) => log.error("periodic queue recovery failed", { error: String(error) }))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
