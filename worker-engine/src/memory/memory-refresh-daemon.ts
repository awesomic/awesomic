import type { DreamSafetyStage } from "@/safety-screen/dream-safety-stage.ts";
import { createLogger } from "@/shared/logger.ts";
import type { MemoryRefreshService } from "./memory-refresh-service.ts";

const log = createLogger("personal-memory-refresh");

interface RefreshScheduler {
  set(callback: () => void, intervalMs: number): ReturnType<typeof setInterval>;
  clear(handle: ReturnType<typeof setInterval>): void;
}

const defaultScheduler: RefreshScheduler = {
  set(callback, intervalMs) {
    const handle = setInterval(callback, intervalMs);
    handle.unref?.();
    return handle;
  },
  clear: clearInterval,
};

/** Screening stops taking new users after this much of a tick, so the next refresh is not held up. */
const SAFETY_SCREEN_TICK_BUDGET_MS = 4 * 60_000;
/** Investigations stop claiming new candidates after this much more (one always runs). */
const SAFETY_INVESTIGATION_TICK_BUDGET_MS = 4 * 60_000;

export function createMemoryRefreshDaemon(options: {
  /** Personal Memory refresh; absent when the worker has no Anthropic key. */
  service?: MemoryRefreshService;
  /**
   * The dream's protected stage: after the refresh batch, screens its own due
   * users. Fail-open: it can never fail or feed the refresh.
   */
  safety?: DreamSafetyStage;
  intervalMs?: number;
  batchSize?: number;
  safetyBatchSize?: number;
  investigationsPerTick?: number;
  scheduler?: RefreshScheduler;
  now?: () => number;
}) {
  const intervalMs = options.intervalMs ?? 5 * 60_000;
  const batchSize = options.batchSize ?? 20;
  // Most due users have nothing new and cost two indexed reads, so the screen takes a wider batch.
  const safetyBatchSize = options.safetyBatchSize ?? 50;
  const investigationsPerTick = options.investigationsPerTick ?? 3;
  const now = options.now ?? Date.now;
  const scheduler = options.scheduler ?? defaultScheduler;
  let timer: ReturnType<typeof setInterval> | null = null;
  let activeTick: Promise<void> | null = null;
  let activeRunAbortController: AbortController | null = null;
  let shutdownError: unknown;
  let stopping = false;

  /** Fail-open: a broken safety stage logs a metadata-only warning and the dream moves on. */
  async function screenDueUsers(): Promise<void> {
    const safety = options.safety;
    if (!safety || stopping) return;
    const abortController = new AbortController();
    activeRunAbortController = abortController;
    const deadline = now() + SAFETY_SCREEN_TICK_BUDGET_MS;
    try {
      for (const userId of await safety.screen.dueUserIds(safetyBatchSize)) {
        if (stopping || now() > deadline) break;
        // The daily budget is spent: everyone left stays due for tomorrow.
        if ((await safety.screen.screenUser(userId, abortController.signal)) === "deferred") break;
      }
    } catch (error) {
      log.warn("dream safety screen failed", { error_name: error instanceof Error ? error.name : "NonError" });
    }
    try {
      // Investigations get their own time slice after the screen's; the first one always runs.
      const investigationDeadline = Math.max(deadline, now()) + SAFETY_INVESTIGATION_TICK_BUDGET_MS;
      if (!stopping) {
        await safety.investigation.investigatePending(
          investigationsPerTick,
          abortController.signal,
          investigationDeadline,
        );
      }
    } catch (error) {
      log.warn("dream safety investigation failed", { error_name: error instanceof Error ? error.name : "NonError" });
    }
    try {
      if (!stopping) await safety.alerts.notifyPending();
    } catch (error) {
      log.warn("dream safety alerts failed", { error_name: error instanceof Error ? error.name : "NonError" });
    } finally {
      if (activeRunAbortController === abortController) activeRunAbortController = null;
    }
  }

  function tick(): Promise<void> {
    if (stopping) return activeTick ?? Promise.resolve();
    if (activeTick) return activeTick;
    const current = (async () => {
      try {
        const service = options.service;
        if (service) {
          await service.recoverStaleReservations(batchSize);
          if (stopping) return;
          const userIds = await service.dueUserIds(batchSize);
          for (const userId of userIds) {
            if (stopping) break;
            const abortController = new AbortController();
            activeRunAbortController = abortController;
            try {
              await service.runUser(userId, abortController.signal);
            } finally {
              if (activeRunAbortController === abortController) activeRunAbortController = null;
            }
          }
        }
      } catch (error) {
        // Metadata only: never log source messages, provider output, or arbitrary error text.
        log.error("personal Memory refresh tick failed", {
          error_name: error instanceof Error ? error.name : "NonError",
        });
        if (stopping) shutdownError = error;
      }
      await screenDueUsers();
    })();
    const settled = current.finally(() => {
      if (activeTick === settled) activeTick = null;
    });
    activeTick = settled;
    return settled;
  }

  return {
    tick,
    start() {
      if (timer) return;
      stopping = false;
      shutdownError = undefined;
      void tick();
      timer = scheduler.set(() => void tick(), intervalMs);
      log.info("started", { interval_ms: intervalMs, batch_size: batchSize });
    },
    async stop() {
      stopping = true;
      activeRunAbortController?.abort();
      if (timer) {
        scheduler.clear(timer);
        timer = null;
      }
      await activeTick;
      if (shutdownError) {
        const error = shutdownError;
        shutdownError = undefined;
        throw error;
      }
      log.info("stopped");
    },
  };
}

export type MemoryRefreshDaemon = ReturnType<typeof createMemoryRefreshDaemon>;
