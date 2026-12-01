import { DEFAULT_STORAGE_SWEEP_INTERVAL_MS } from "@/shared/config.ts";
import { createLogger } from "@/shared/logger.ts";

export { DEFAULT_STORAGE_SWEEP_INTERVAL_MS };

const log = createLogger("storage-sweep");

export interface StorageSweepRuleResult {
  tasksScanned?: number;
  checkpointsPruned?: number;
  bytesFreed?: number | null;
  failures?: number;
}

export interface StorageSweepCycleResult {
  rulesRun: number;
  tasksScanned: number;
  checkpointsPruned: number;
  bytesFreed: number | null;
  failures: number;
}

export interface StorageSweepRule {
  name: string;
  sweep(): Promise<StorageSweepRuleResult>;
}

export interface StorageSweepDaemon {
  start(): void;
  stop(): void;
  tick(): Promise<StorageSweepCycleResult>;
}

export interface StorageSweepScheduler {
  set(fn: () => void, ms: number): ReturnType<typeof setInterval>;
  clear(handle: ReturnType<typeof setInterval>): void;
}

export interface StorageSweepDaemonOptions {
  rules: StorageSweepRule[];
  isEnabled: () => boolean;
  intervalMs?: number;
  scheduler?: StorageSweepScheduler;
}

const defaultScheduler: StorageSweepScheduler = {
  set(fn, ms) {
    const handle = setInterval(fn, ms);
    handle.unref?.();
    return handle;
  },
  clear(handle) {
    clearInterval(handle);
  },
};

function emptyCycle(): StorageSweepCycleResult {
  return {
    rulesRun: 0,
    tasksScanned: 0,
    checkpointsPruned: 0,
    bytesFreed: null,
    failures: 0,
  };
}

export function createStorageSweepDaemon(options: StorageSweepDaemonOptions): StorageSweepDaemon {
  const scheduler = options.scheduler ?? defaultScheduler;
  const intervalMs = options.intervalMs ?? DEFAULT_STORAGE_SWEEP_INTERVAL_MS;
  let timer: ReturnType<typeof setInterval> | null = null;
  let isRunning = false;

  async function tick(): Promise<StorageSweepCycleResult> {
    if (!options.isEnabled()) return emptyCycle();
    if (isRunning) return emptyCycle();

    isRunning = true;
    const summary = emptyCycle();
    try {
      for (const rule of options.rules) {
        try {
          const result = await rule.sweep();
          summary.rulesRun += 1;
          summary.tasksScanned += result.tasksScanned ?? 0;
          summary.checkpointsPruned += result.checkpointsPruned ?? 0;
          summary.failures += result.failures ?? 0;
          if (typeof result.bytesFreed === "number") {
            summary.bytesFreed = (summary.bytesFreed ?? 0) + result.bytesFreed;
          }
        } catch (err) {
          summary.failures += 1;
          log.error("storage sweep rule failed", {
            rule: rule.name,
            error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
          });
        }
      }
      log.info("storage sweep cycle", {
        rules_run: summary.rulesRun,
        tasks_scanned: summary.tasksScanned,
        checkpoints_pruned: summary.checkpointsPruned,
        bytes_freed: summary.bytesFreed,
        failures: summary.failures,
      });
      return summary;
    } finally {
      isRunning = false;
    }
  }

  return {
    start(): void {
      if (timer) return;
      if (!options.isEnabled()) {
        log.info("storage sweep disabled (STORAGE_SWEEP_ENABLED is not true)");
        return;
      }
      timer = scheduler.set(() => {
        void tick();
      }, intervalMs);
      log.info("started", { interval_ms: intervalMs, rules: options.rules.map((rule) => rule.name) });
    },
    stop(): void {
      if (!timer) return;
      scheduler.clear(timer);
      timer = null;
      log.info("stopped");
    },
    tick,
  };
}
