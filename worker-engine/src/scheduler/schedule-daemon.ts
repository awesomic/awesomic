/**
 * Scheduler daemon — the cron loop. Each tick claims due schedules (atomic
 * FOR UPDATE SKIP LOCKED + reserve + advance, all inside the store), then fires
 * each one via the shared `startScheduledTurn`. Modeled on the orphan-sweep /
 * crawl-worker daemons: `setInterval` + `unref` + an `isRunning` reentrancy
 * guard so a slow tick never overlaps the next, and per-schedule try/catch so
 * one bad schedule cannot wedge the whole tick.
 *
 * Multi-replica safe: the row claim's SKIP LOCKED + the execution UNIQUE +
 * `claimAgentSessionForTurn`'s session lock together prevent double-firing.
 * Gated behind SCHEDULER_ENABLED (default-off) at the main.ts call site.
 */

import type { SchedulingStore } from "@/scheduling/scheduling-service.ts";
import { createLogger } from "@/shared/logger.ts";
import { dispatchClaimedFire, type ScheduledTurnDeps, startScheduledTurn } from "./start-scheduled-turn.ts";

const log = createLogger("schedule-daemon");

const DEFAULT_INTERVAL_MS = 30_000;
const DEFAULT_BATCH_SIZE = 5;

export interface ScheduleDaemonOptions {
  scheduling: SchedulingStore;
  turnDeps: ScheduledTurnDeps;
  intervalMs?: number;
  batchSize?: number;
  now?: () => Date;
  /** Test seam — defaults to the real fire path. */
  runTurn?: typeof startScheduledTurn;
}

export interface ScheduleDaemon {
  start(): void;
  stop(): void;
  /** Run one tick immediately. Exposed for tests; the timer calls it internally. */
  tick(): Promise<void>;
}

export function createScheduleDaemon(opts: ScheduleDaemonOptions): ScheduleDaemon {
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;
  const now = opts.now ?? (() => new Date());
  const runTurn = opts.runTurn ?? startScheduledTurn;
  let timer: ReturnType<typeof setInterval> | null = null;
  let isRunning = false;

  async function fireOne(fire: Awaited<ReturnType<SchedulingStore["claimDueSchedules"]>>[number]): Promise<void> {
    try {
      await dispatchClaimedFire(opts.turnDeps, opts.scheduling, fire, runTurn);
    } catch (err) {
      // Isolate a bad schedule (dispatchClaimedFire already marked it failed).
      log.error("schedule fire failed", { schedule_id: fire.schedule.id, error: String(err) });
    }
  }

  async function tick(): Promise<void> {
    if (isRunning) return; // reentrancy guard — a slow tick must not overlap the next timer fire
    isRunning = true;
    try {
      const fires = await opts.scheduling.claimDueSchedules(now(), batchSize);
      for (const fire of fires) {
        await fireOne(fire);
      }
    } catch (err) {
      log.error("schedule tick failed", { error: String(err) });
    } finally {
      isRunning = false;
    }
  }

  return {
    start() {
      if (timer) return;
      timer = setInterval(() => void tick(), intervalMs);
      timer.unref();
      log.info("schedule daemon started", { interval_ms: intervalMs, batch_size: batchSize });
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    tick,
  };
}
