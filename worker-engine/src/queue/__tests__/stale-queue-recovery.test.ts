import { describe, expect, jest, test } from "bun:test";
import { recoverStaleQueueEntries, startStaleQueueRecovery } from "../stale-queue-recovery.ts";

const quietLog = { error: () => undefined };
const TICK_MS = 5;

/**
 * The schedule runs on a fake clock: a real one let a loaded runner stall the event loop past
 * the whole observation window, so a fixed sleep saw one tick where the code had run two (#4606).
 */
async function withFakeClock(run: () => Promise<void>): Promise<void> {
  jest.useFakeTimers();
  try {
    await run();
  } finally {
    jest.useRealTimers();
  }
}

/** Lets a settled recovery run reach the schedule's `.finally`, which frees the next tick. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
}

describe("periodic queue recovery", () => {
  test("runs on every tick, never overlaps a slow run, and stops", async () => {
    await withFakeClock(async () => {
      const finishers: Array<() => void> = [];
      let active = 0;
      let maxActive = 0;
      const recovery = startStaleQueueRecovery(
        () => {
          active++;
          maxActive = Math.max(maxActive, active);
          return new Promise<void>((resolve) =>
            finishers.push(() => {
              active--;
              resolve();
            }),
          );
        },
        quietLog,
        TICK_MS,
      );
      const finish = async (run: number) => {
        const finisher = finishers[run];
        if (!finisher) throw new Error(`recovery run ${run + 1} never started`);
        finisher();
        await settle();
      };

      jest.advanceTimersByTime(TICK_MS);
      expect(finishers).toHaveLength(1);
      // Four more ticks while the first run is still in flight start nothing.
      jest.advanceTimersByTime(4 * TICK_MS);
      expect(finishers).toHaveLength(1);

      await finish(0);
      jest.advanceTimersByTime(TICK_MS);
      expect(finishers).toHaveLength(2);

      await finish(1);
      recovery.stop();
      jest.advanceTimersByTime(10 * TICK_MS);

      expect(finishers).toHaveLength(2);
      expect(maxActive).toBe(1);
    });
  });

  test("a failed run is logged and the next tick still runs", async () => {
    await withFakeClock(async () => {
      let calls = 0;
      const errors: string[] = [];
      const recovery = startStaleQueueRecovery(
        async () => {
          calls++;
          throw new Error("redis down");
        },
        { error: (message) => errors.push(message) },
        TICK_MS,
      );

      jest.advanceTimersByTime(TICK_MS);
      await settle();
      jest.advanceTimersByTime(TICK_MS);
      await settle();
      recovery.stop();

      expect(calls).toBe(2);
      expect(errors).toEqual(["periodic queue recovery failed", "periodic queue recovery failed"]);
    });
  });

  test("recovery is lock-aware: ownership is read from pg_locks for each job", async () => {
    const queries: string[] = [];
    const db = {
      query: async (sql: string) => {
        queries.push(sql);
        return { rows: [{ owned: true, is_running: true }] };
      },
    };
    let seen: { requeueRunning?: boolean; owned?: boolean; running?: boolean } = {};
    const queue = {
      recoverStaleEntries: async (
        checkRun: (runId: string) => Promise<boolean>,
        options?: { requeueRunning?: boolean; isOwned?: (jobId: string) => Promise<boolean> },
      ) => {
        seen = {
          requeueRunning: options?.requeueRunning,
          owned: await options?.isOwned?.("job-1"),
          running: await checkRun("run-1"),
        };
        return 0;
      },
    };

    await recoverStaleQueueEntries(queue, db as never);

    expect(seen).toEqual({ requeueRunning: true, owned: true, running: true });
    expect(queries[0]).toContain("pg_locks");
  });
});
