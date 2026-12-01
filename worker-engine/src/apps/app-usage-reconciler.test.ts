import { describe, expect, test } from "bun:test";
import {
  APP_USAGE_RECONCILE_INTERVAL_MS,
  type AppUsageReconcileResult,
  computeAppHealth,
  createAppUsageReconcilerDaemon,
  driftRatio,
  type ReconcilerScheduler,
} from "./app-usage-reconciler.ts";

describe("app health", () => {
  test("flags a Verified app under 90 % only once it has at least 50 calls", () => {
    const rows = computeAppHealth(
      new Map([
        ["gmail", { calls: 50, succeeded: 44 }],
        ["slack", { calls: 49, succeeded: 30 }],
        ["notion", { calls: 100, succeeded: 90 }],
        ["zz-beta-app", { calls: 80, succeeded: 8 }],
        ["discord", { calls: 0, succeeded: 0 }],
      ]),
    );
    expect(rows.map((row) => [row.toolkit, row.verified, row.success_rate, row.below_threshold])).toEqual([
      ["notion", true, 0.9, false],
      ["zz-beta-app", false, 0.1, false],
      ["gmail", true, 0.88, true],
      ["slack", true, 0.6122, false],
    ]);
  });
});

describe("drift", () => {
  test("is the share of Composio's metered calls we do not hold a row for, either way", () => {
    expect(driftRatio(0, 0)).toBe(0);
    expect(driftRatio(0, 3)).toBe(1);
    expect(driftRatio(51, 50)).toBe(0.0196);
    expect(driftRatio(50, 52)).toBe(0.04);
  });
});

describe("reconciliation daemon", () => {
  test("runs shortly after start, then daily, and stops cleanly", () => {
    const scheduled: Array<{ kind: string; ms: number; fn: () => void }> = [];
    const cleared: number[] = [];
    const scheduler: ReconcilerScheduler = {
      setTimeout: (fn, ms) => {
        scheduled.push({ kind: "once", ms, fn });
        return scheduled.length as unknown as ReturnType<typeof setTimeout>;
      },
      setInterval: (fn, ms) => {
        scheduled.push({ kind: "every", ms, fn });
        return scheduled.length as unknown as ReturnType<typeof setInterval>;
      },
      clear: (handle) => cleared.push(handle as unknown as number),
    };
    let runs = 0;
    const daemon = createAppUsageReconcilerDaemon(
      async (): Promise<AppUsageReconcileResult> => {
        runs += 1;
        return { skipped: true };
      },
      { scheduler, startupDelayMs: 1_000 },
    );
    daemon.start();
    daemon.start();
    expect(scheduled.map(({ kind, ms }) => [kind, ms])).toEqual([
      ["once", 1_000],
      ["every", APP_USAGE_RECONCILE_INTERVAL_MS],
    ]);
    for (const entry of scheduled) entry.fn();
    expect(runs).toBe(2);
    daemon.stop();
    expect(cleared).toEqual([1, 2]);
  });
});
