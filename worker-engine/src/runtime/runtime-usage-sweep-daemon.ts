/**
 * Periodic runtime LLM usage sweep (runtime-usage-reconciler.ts). The sweep is
 * deliberately the ONLY settlement mechanism — no turn-end hook, no next-mint
 * hook — so abandoned and suspended servers settle on the same cadence as live
 * ones (plan-review B2). Safe to run on every worker process: the sweep itself
 * takes a session-scoped advisory lock and skips when another holds it.
 *
 * Mirrors `provisioning-reaper-daemon.ts`: injectable scheduler + sweep for
 * deterministic tests. `isEnabled` is re-read every tick, so an injected
 * dynamic flag source takes effect live — but the default `main.ts` wiring
 * closes over the boot-time config snapshot, so flipping
 * RUNTIME_SERVERS_ENABLED still needs the usual worker restart/env reload.
 */

import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";
import { RUNTIME_USAGE_SWEEP_INTERVAL_MS, sweepRuntimeLlmUsage } from "./runtime-usage-reconciler.ts";

const daemonLog = createLogger("runtime-usage-sweep");

export interface RuntimeUsageSweepDaemon {
  start(): void;
  stop(): void;
}

/** Minimal timer surface, injectable so tests drive ticks without real time. */
export interface SweepScheduler {
  set(fn: () => void, ms: number): ReturnType<typeof setInterval>;
  clear(handle: ReturnType<typeof setInterval>): void;
}

export interface RuntimeUsageSweepDaemonDeps {
  pool: PgPool;
  /** RUNTIME_SERVERS_ENABLED — the whole feature's kill-switch. */
  isEnabled: () => boolean;
}

export interface RuntimeUsageSweepDaemonOptions {
  intervalMs?: number;
  scheduler?: SweepScheduler;
  /** Test seam (like `scheduler`): defaults to the real reconciler sweep. */
  sweep?: typeof sweepRuntimeLlmUsage;
}

const defaultScheduler: SweepScheduler = {
  set(fn, ms) {
    const handle = setInterval(fn, ms);
    handle.unref?.();
    return handle;
  },
  clear(handle) {
    clearInterval(handle);
  },
};

export function createRuntimeUsageSweepDaemon(
  deps: RuntimeUsageSweepDaemonDeps,
  options: RuntimeUsageSweepDaemonOptions = {},
): RuntimeUsageSweepDaemon {
  const intervalMs = options.intervalMs ?? RUNTIME_USAGE_SWEEP_INTERVAL_MS;
  const scheduler = options.scheduler ?? defaultScheduler;
  const sweep = options.sweep ?? sweepRuntimeLlmUsage;
  let timer: ReturnType<typeof setInterval> | null = null;

  async function tick(): Promise<void> {
    if (!deps.isEnabled()) return;
    try {
      await sweep({ pool: deps.pool });
    } catch (err) {
      daemonLog.error("runtime usage sweep tick failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  return {
    start(): void {
      if (timer) return;
      if (!deps.isEnabled()) {
        daemonLog.info("runtime usage sweep disabled (RUNTIME_SERVERS_ENABLED is not true)");
        return;
      }
      daemonLog.info("started", { interval_ms: intervalMs });
      timer = scheduler.set(() => {
        void tick();
      }, intervalMs);
    },
    stop(): void {
      if (timer) {
        scheduler.clear(timer);
        timer = null;
        daemonLog.info("stopped");
      }
    },
  };
}
