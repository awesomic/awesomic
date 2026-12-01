import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { RUNTIME_USAGE_SWEEP_INTERVAL_MS, type SweepDeps, type SweepResult } from "../runtime-usage-reconciler.ts";
import { createRuntimeUsageSweepDaemon, type SweepScheduler } from "../runtime-usage-sweep-daemon.ts";

const POOL = {} as PgPool;

function fakeScheduler(): {
  scheduler: SweepScheduler;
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

function fakeSweep(result?: Partial<SweepResult> | Error) {
  const calls: SweepDeps[] = [];
  const sweep = async (deps: SweepDeps): Promise<SweepResult> => {
    calls.push(deps);
    if (result instanceof Error) throw result;
    return {
      skipped: false,
      groups: 0,
      billedGroups: 0,
      billedUsd: 0,
      settledRows: 0,
      escapedRows: 0,
      ...result,
    };
  };
  return { sweep, calls };
}

describe("createRuntimeUsageSweepDaemon", () => {
  test("start() is a no-op when runtime servers are disabled at boot", () => {
    const fake = fakeScheduler();
    const { sweep, calls } = fakeSweep();
    const daemon = createRuntimeUsageSweepDaemon(
      { pool: POOL, isEnabled: () => false },
      { scheduler: fake.scheduler, sweep },
    );
    daemon.start();
    expect(fake.state.setCalls).toBe(0);
    expect(calls).toEqual([]);
  });

  test("tick runs the sweep against the pool; default interval is the named contract", async () => {
    const fake = fakeScheduler();
    const { sweep, calls } = fakeSweep();
    const daemon = createRuntimeUsageSweepDaemon(
      { pool: POOL, isEnabled: () => true },
      { scheduler: fake.scheduler, sweep },
    );
    daemon.start();
    expect(fake.state.intervalMs).toBe(RUNTIME_USAGE_SWEEP_INTERVAL_MS);

    fake.tick();
    fake.tick();
    await Bun.sleep(1);

    expect(calls).toHaveLength(2);
    expect(calls[0]?.pool).toBe(POOL);
  });

  test("isEnabled is re-checked every tick — a dynamic flag source stops sweeping live", async () => {
    const fake = fakeScheduler();
    const { sweep, calls } = fakeSweep();
    let enabled = true;
    const daemon = createRuntimeUsageSweepDaemon(
      { pool: POOL, isEnabled: () => enabled },
      { scheduler: fake.scheduler, sweep },
    );
    daemon.start();
    fake.tick();
    enabled = false;
    fake.tick();
    await Bun.sleep(1);
    expect(calls).toHaveLength(1);
  });

  test("a throwing sweep is swallowed — the daemon keeps ticking", async () => {
    const fake = fakeScheduler();
    const { sweep, calls } = fakeSweep(new Error("db down"));
    const daemon = createRuntimeUsageSweepDaemon(
      { pool: POOL, isEnabled: () => true },
      { scheduler: fake.scheduler, sweep },
    );
    daemon.start();
    fake.tick();
    await Bun.sleep(1);
    fake.tick();
    await Bun.sleep(1);
    expect(calls).toHaveLength(2);
  });

  test("start() is idempotent and stop() clears the timer", () => {
    const fake = fakeScheduler();
    const { sweep } = fakeSweep();
    const daemon = createRuntimeUsageSweepDaemon(
      { pool: POOL, isEnabled: () => true },
      { scheduler: fake.scheduler, sweep },
    );
    daemon.start();
    daemon.start();
    expect(fake.state.setCalls).toBe(1);
    daemon.stop();
    expect(fake.state.cleared).toBe(true);
  });
});
