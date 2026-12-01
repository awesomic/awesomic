import { describe, expect, test } from "bun:test";
import {
  createStorageSweepDaemon,
  DEFAULT_STORAGE_SWEEP_INTERVAL_MS,
  type StorageSweepRule,
  type StorageSweepScheduler,
} from "../sweep-daemon.ts";

function fakeScheduler(): {
  scheduler: StorageSweepScheduler;
  tick(): void;
  state: { intervalMs: number | null; cleared: boolean; setCalls: number };
} {
  let beat: (() => void) | null = null;
  const handle = {} as ReturnType<typeof setInterval>;
  const state = { intervalMs: null as number | null, cleared: false, setCalls: 0 };
  return {
    scheduler: {
      set(fn, ms) {
        beat = fn;
        state.intervalMs = ms;
        state.setCalls++;
        return handle;
      },
      clear(h) {
        if (h === handle) state.cleared = true;
        beat = null;
      },
    },
    tick: () => beat?.(),
    state,
  };
}

function rule(name: string, result: Awaited<ReturnType<StorageSweepRule["sweep"]>> | Error): StorageSweepRule {
  return {
    name,
    async sweep() {
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

describe("createStorageSweepDaemon", () => {
  test("start() is a no-op when disabled at boot", () => {
    const fake = fakeScheduler();
    const daemon = createStorageSweepDaemon({
      rules: [rule("checkpoint-retention", { tasksScanned: 1 })],
      isEnabled: () => false,
      scheduler: fake.scheduler,
    });

    daemon.start();

    expect(fake.state.setCalls).toBe(0);
  });

  test("tick runs pluggable rules and aggregates one cycle summary", async () => {
    const daemon = createStorageSweepDaemon({
      rules: [
        rule("checkpoint-retention", { tasksScanned: 2, checkpointsPruned: 3, bytesFreed: null, failures: 1 }),
        rule("future-rule", { tasksScanned: 4, checkpointsPruned: 0, bytesFreed: 25, failures: 0 }),
      ],
      isEnabled: () => true,
    });

    await expect(daemon.tick()).resolves.toMatchObject({
      rulesRun: 2,
      tasksScanned: 6,
      checkpointsPruned: 3,
      bytesFreed: 25,
      failures: 1,
    });
  });

  test("a throwing rule increments failures and does not stop later rules", async () => {
    const daemon = createStorageSweepDaemon({
      rules: [
        rule("bad", new Error("boom")),
        rule("good", { tasksScanned: 1, checkpointsPruned: 2, bytesFreed: null, failures: 0 }),
      ],
      isEnabled: () => true,
    });

    await expect(daemon.tick()).resolves.toMatchObject({
      rulesRun: 1,
      tasksScanned: 1,
      checkpointsPruned: 2,
      failures: 1,
    });
  });

  test("start() uses the hourly default interval and stop() clears the timer", () => {
    const fake = fakeScheduler();
    const daemon = createStorageSweepDaemon({
      rules: [],
      isEnabled: () => true,
      scheduler: fake.scheduler,
    });

    daemon.start();
    expect(fake.state.intervalMs).toBe(DEFAULT_STORAGE_SWEEP_INTERVAL_MS);
    daemon.stop();
    expect(fake.state.cleared).toBe(true);
  });
});
