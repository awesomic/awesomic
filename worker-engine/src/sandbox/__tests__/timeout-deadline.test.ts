import { describe, expect, test } from "bun:test";
import {
  ensureSandboxTimeoutCoverage,
  ensureSandboxTimeoutRemaining,
  PROJECT_VM_SESSION_CEILING_MS,
  planSandboxTimeoutExtension,
  SANDBOX_TIMEOUT_EXTENSION_MIN_MS,
} from "../timeout-deadline.ts";

const MINUTE_MS = 60_000;

describe("planSandboxTimeoutExtension", () => {
  test("extends an aged session by only the missing deadline delta", () => {
    expect(
      planSandboxTimeoutExtension({
        createdAtMs: 1_000,
        timeoutMs: 30 * MINUTE_MS,
        nowMs: 1_000 + 29 * MINUTE_MS,
        targetRemainingMs: 30 * MINUTE_MS,
      }),
    ).toBe(29 * MINUTE_MS);
  });

  test("never crosses the 24-hour session ceiling", () => {
    expect(PROJECT_VM_SESSION_CEILING_MS).toBe(24 * 60 * MINUTE_MS);
    expect(
      planSandboxTimeoutExtension({
        createdAtMs: 0,
        timeoutMs: PROJECT_VM_SESSION_CEILING_MS - 2 * MINUTE_MS,
        nowMs: PROJECT_VM_SESSION_CEILING_MS - 2 * MINUTE_MS,
        targetRemainingMs: 30 * MINUTE_MS,
      }),
    ).toBe(2 * MINUTE_MS);
  });

  test("skips sub-second deltas rejected by the provider", () => {
    expect(SANDBOX_TIMEOUT_EXTENSION_MIN_MS).toBe(1_000);
    expect(
      planSandboxTimeoutExtension({
        createdAtMs: 0,
        timeoutMs: 30 * MINUTE_MS,
        nowMs: 999,
        targetRemainingMs: 30 * MINUTE_MS,
      }),
    ).toBe(0);
  });
});

test("timeout coverage is false when the provider snapshot cannot prove the requested window", async () => {
  expect(
    await ensureSandboxTimeoutCoverage({ extendTimeout: async () => {}, getTimeoutSnapshot: () => null }, 30_000, 0),
  ).toEqual({ covered: false, extensionMs: 0, remainingMs: null });
});

test("timeout coverage accounts for provider round-trip time after an exact extension", async () => {
  let nowMs = 10_000;
  let timeoutMs = 20_000;
  const sandbox = {
    getTimeoutSnapshot: () => ({ createdAtMs: 0, timeoutMs }),
    extendTimeout: async (ms: number) => {
      timeoutMs += ms;
      nowMs += 250;
    },
  };
  expect(await ensureSandboxTimeoutCoverage(sandbox, 30_000, () => nowMs)).toMatchObject({ covered: true });
});

test("timeout coverage can force a provider refresh when reported coverage is already sufficient", async () => {
  let timeoutMs = 30 * MINUTE_MS;
  const calls: number[] = [];
  const sandbox = {
    getTimeoutSnapshot: () => ({ createdAtMs: 0, timeoutMs }),
    extendTimeout: async (ms: number) => {
      calls.push(ms);
      timeoutMs += ms;
    },
  };

  const result = await ensureSandboxTimeoutCoverage(sandbox, 10 * MINUTE_MS, 0, 10 * MINUTE_MS, 5 * MINUTE_MS);
  expect(calls).toEqual([5 * MINUTE_MS]);
  expect(result).toMatchObject({ covered: true, extensionMs: 5 * MINUTE_MS });
});

test("forced refresh never moves the provider deadline past the app policy cap", async () => {
  const appCapMs = 120 * MINUTE_MS;
  let timeoutMs = appCapMs;
  const calls: number[] = [];
  const sandbox = {
    getTimeoutSnapshot: () => ({ createdAtMs: 0, timeoutMs }),
    extendTimeout: async (ms: number) => {
      calls.push(ms);
      timeoutMs += ms;
    },
  };

  const result = await ensureSandboxTimeoutCoverage(
    sandbox,
    MINUTE_MS,
    appCapMs - MINUTE_MS,
    MINUTE_MS,
    MINUTE_MS,
    appCapMs,
  );
  expect(calls).toEqual([]);
  expect(result).toMatchObject({ covered: true, extensionMs: 0 });
  expect(timeoutMs).toBe(appCapMs);
});

test("forced refresh cap uses the conservative confirmed deadline when SDK metadata overstates coverage", async () => {
  const appCapMs = 120 * MINUTE_MS;
  let confirmedDeadlineMs = appCapMs - MINUTE_MS;
  const calls: number[] = [];
  const sandbox = {
    getTimeoutSnapshot: () => ({ createdAtMs: 0, timeoutMs: appCapMs, confirmedDeadlineMs }),
    extendTimeout: async (ms: number) => {
      calls.push(ms);
      confirmedDeadlineMs += ms;
    },
  };

  await ensureSandboxTimeoutCoverage(sandbox, MINUTE_MS, appCapMs - MINUTE_MS, MINUTE_MS, MINUTE_MS, appCapMs);
  expect(calls).toEqual([MINUTE_MS]);
  expect(confirmedDeadlineMs).toBe(appCapMs);
});

test("timeout coverage never trusts SDK metadata beyond the conservative confirmed deadline", async () => {
  let confirmedDeadlineMs = 0;
  const sandbox = {
    getTimeoutSnapshot: () => ({ createdAtMs: 0, timeoutMs: 30 * MINUTE_MS, confirmedDeadlineMs }),
    extendTimeout: async (ms: number) => {
      confirmedDeadlineMs += ms;
    },
  };

  const result = await ensureSandboxTimeoutCoverage(sandbox, 10 * MINUTE_MS, 0, 10 * MINUTE_MS, 5 * MINUTE_MS);
  expect(result).toMatchObject({ covered: true, extensionMs: 10 * MINUTE_MS, remainingMs: 10 * MINUTE_MS });
});

test("concurrent deadline ensures share one extension flight", async () => {
  let timeoutMs = 30 * MINUTE_MS;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: number[] = [];
  const sandbox = {
    getTimeoutSnapshot: () => ({ createdAtMs: 0, timeoutMs }),
    extendTimeout: async (ms: number) => {
      calls.push(ms);
      await gate;
      timeoutMs += ms;
    },
  };

  const first = ensureSandboxTimeoutRemaining(sandbox, 30 * MINUTE_MS, 10 * MINUTE_MS);
  const second = ensureSandboxTimeoutRemaining(sandbox, 30 * MINUTE_MS, 10 * MINUTE_MS);
  await Promise.resolve();
  expect(calls).toEqual([10 * MINUTE_MS]);
  release();
  expect(await Promise.all([first, second])).toEqual([10 * MINUTE_MS, 0]);
});
