import { describe, expect, test } from "bun:test";
import {
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TARGET_REMAINING_MS,
  type HeartbeatScheduler,
  startSandboxTimeoutHeartbeat,
} from "../timeout-heartbeat.ts";

function fakeScheduler(): {
  scheduler: HeartbeatScheduler;
  tick(): void;
  registeredIntervalMs: number | null;
  cleared: boolean;
} {
  let beat: (() => void) | null = null;
  const state = { registeredIntervalMs: null as number | null, cleared: false };
  const handle = {} as ReturnType<typeof setInterval>;
  return {
    scheduler: {
      set(fn, ms) {
        beat = fn;
        state.registeredIntervalMs = ms;
        return handle;
      },
      clear(candidate) {
        if (candidate === handle) state.cleared = true;
        beat = null;
      },
    },
    tick() {
      beat?.();
    },
    get registeredIntervalMs() {
      return state.registeredIntervalMs;
    },
    get cleared() {
      return state.cleared;
    },
  };
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("startSandboxTimeoutHeartbeat", () => {
  test("replenishes only elapsed provider deadline time", async () => {
    const fake = fakeScheduler();
    const calls: number[] = [];
    let timeoutMs = 30_000;
    let nowMs = 0;
    startSandboxTimeoutHeartbeat(
      {
        getTimeoutSnapshot: () => ({ createdAtMs: 0, timeoutMs }),
        extendTimeout: async (ms) => {
          calls.push(ms);
          timeoutMs += ms;
        },
      },
      { scheduler: fake.scheduler, intervalMs: 1, targetRemainingMs: 30_000, now: () => nowMs },
    );

    nowMs = 10_000;
    fake.tick();
    await settle();
    expect(calls).toEqual([10_000]);
    nowMs = 15_000;
    fake.tick();
    await settle();
    expect(calls).toEqual([10_000, 5_000]);
  });

  test("does not overlap provider extension calls", async () => {
    const fake = fakeScheduler();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: number[] = [];
    startSandboxTimeoutHeartbeat(
      {
        getTimeoutSnapshot: () => ({ createdAtMs: 0, timeoutMs: 30_000 }),
        extendTimeout: async (ms) => {
          calls.push(ms);
          await gate;
        },
      },
      { scheduler: fake.scheduler, intervalMs: 1, targetRemainingMs: 30_000, now: () => 10_000 },
    );
    fake.tick();
    fake.tick();
    expect(calls).toEqual([10_000]);
    release();
    await settle();
  });

  test("reports a failed extension and retries on a later beat", async () => {
    const fake = fakeScheduler();
    const errors: unknown[] = [];
    let calls = 0;
    startSandboxTimeoutHeartbeat(
      {
        getTimeoutSnapshot: () => ({ createdAtMs: 0, timeoutMs: 30_000 }),
        extendTimeout: async () => {
          calls++;
          if (calls === 1) throw new Error("transient");
        },
      },
      {
        scheduler: fake.scheduler,
        intervalMs: 1,
        targetRemainingMs: 30_000,
        now: () => 10_000,
        onError: (e) => errors.push(e),
      },
    );
    fake.tick();
    await settle();
    fake.tick();
    await settle();
    expect(calls).toBe(2);
    expect(errors).toHaveLength(1);
  });

  test("stop is idempotent and clears the timer", () => {
    const fake = fakeScheduler();
    const heartbeat = startSandboxTimeoutHeartbeat(
      { extendTimeout: async () => {}, getTimeoutSnapshot: () => null },
      { scheduler: fake.scheduler },
    );
    heartbeat.stop();
    heartbeat.stop();
    expect(fake.cleared).toBe(true);
  });

  test("ships the 10-minute cadence and 30-minute remaining target", () => {
    expect(HEARTBEAT_INTERVAL_MS).toBe(10 * 60 * 1000);
    expect(HEARTBEAT_TARGET_REMAINING_MS).toBe(30 * 60 * 1000);
  });
});
