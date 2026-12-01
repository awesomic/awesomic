import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { SANDBOX_USAGE_SWEEP_INTERVAL_MS, type SweepDeps, type SweepResult } from "../sandbox-usage-reconciler.ts";
import { createSandboxUsageSweepDaemon, type SweepScheduler } from "../sandbox-usage-sweep-daemon.ts";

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

describe("createSandboxUsageSweepDaemon", () => {
  test("start() is a no-op when the Vercel-sandbox path is disabled at boot", () => {
    const fake = fakeScheduler();
    const { sweep, calls } = fakeSweep();
    const daemon = createSandboxUsageSweepDaemon(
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
    const daemon = createSandboxUsageSweepDaemon(
      { pool: POOL, isEnabled: () => true },
      { scheduler: fake.scheduler, sweep },
    );
    daemon.start();
    expect(fake.state.intervalMs).toBe(SANDBOX_USAGE_SWEEP_INTERVAL_MS);

    fake.tick();
    fake.tick();
    await Bun.sleep(1);

    expect(calls).toHaveLength(2);
    expect(calls[0]?.pool).toBe(POOL);
  });

  test("a tick re-reads isEnabled and skips the sweep when flipped off", async () => {
    const fake = fakeScheduler();
    const { sweep, calls } = fakeSweep();
    let enabled = true;
    const daemon = createSandboxUsageSweepDaemon(
      { pool: POOL, isEnabled: () => enabled },
      { scheduler: fake.scheduler, sweep },
    );
    daemon.start();
    enabled = false;
    fake.tick();
    await Bun.sleep(1);
    expect(calls).toHaveLength(0);
  });

  test("a sweep that throws does not crash the tick", async () => {
    const fake = fakeScheduler();
    const { sweep } = fakeSweep(new Error("boom"));
    const daemon = createSandboxUsageSweepDaemon(
      { pool: POOL, isEnabled: () => true },
      { scheduler: fake.scheduler, sweep },
    );
    daemon.start();
    expect(() => {
      fake.tick();
    }).not.toThrow();
    await Bun.sleep(1);
  });

  test("stop() clears the scheduled timer", () => {
    const fake = fakeScheduler();
    const { sweep } = fakeSweep();
    const daemon = createSandboxUsageSweepDaemon(
      { pool: POOL, isEnabled: () => true },
      { scheduler: fake.scheduler, sweep },
    );
    daemon.start();
    daemon.stop();
    expect(fake.state.cleared).toBe(true);
  });
});
