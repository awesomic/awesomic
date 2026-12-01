/**
 * Periodic sbx_ LLM usage sweep (sandbox-usage-reconciler.ts). The sweep is
 * deliberately the ONLY settlement mechanism — no turn-end hook — so crashed and
 * abandoned turns settle on the same cadence as clean ones. Safe to run on every
 * worker process: the sweep itself takes a session-scoped advisory lock and skips
 * when another holds it.
 *
 * Mirrors `runtime-usage-sweep-daemon.ts`: injectable scheduler + sweep for
 * deterministic tests. `isEnabled` is re-read every tick, but the default
 * `main.ts` wiring closes over the boot-time config snapshot, so flipping
 * USE_VERCEL_SANDBOX still needs the usual worker restart/env reload.
 */

import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";
import { SANDBOX_USAGE_SWEEP_INTERVAL_MS, sweepSandboxLlmUsage } from "./sandbox-usage-reconciler.ts";

const daemonLog = createLogger("sandbox-usage-sweep");

export interface SandboxUsageSweepDaemon {
  start(): void;
  stop(): void;
}

/** Minimal timer surface, injectable so tests drive ticks without real time. */
export interface SweepScheduler {
  set(fn: () => void, ms: number): ReturnType<typeof setInterval>;
  clear(handle: ReturnType<typeof setInterval>): void;
}

export interface SandboxUsageSweepDaemonDeps {
  pool: PgPool;
  /** USE_VERCEL_SANDBOX — the sbx_ path's kill-switch. */
  isEnabled: () => boolean;
}

export interface SandboxUsageSweepDaemonOptions {
  intervalMs?: number;
  scheduler?: SweepScheduler;
  /** Test seam (like `scheduler`): defaults to the real reconciler sweep. */
  sweep?: typeof sweepSandboxLlmUsage;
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

export function createSandboxUsageSweepDaemon(
  deps: SandboxUsageSweepDaemonDeps,
  options: SandboxUsageSweepDaemonOptions = {},
): SandboxUsageSweepDaemon {
  const intervalMs = options.intervalMs ?? SANDBOX_USAGE_SWEEP_INTERVAL_MS;
  const scheduler = options.scheduler ?? defaultScheduler;
  const sweep = options.sweep ?? sweepSandboxLlmUsage;
  let timer: ReturnType<typeof setInterval> | null = null;

  async function tick(): Promise<void> {
    if (!deps.isEnabled()) return;
    try {
      await sweep({ pool: deps.pool });
    } catch (err) {
      daemonLog.error("sandbox usage sweep tick failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  return {
    start(): void {
      if (timer) return;
      if (!deps.isEnabled()) {
        daemonLog.info("sandbox usage sweep disabled (USE_VERCEL_SANDBOX is not true)");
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
