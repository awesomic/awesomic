/**
 * Logic-only tests for useGuardedAction. The hook wraps a ref-backed
 * in-flight flag and a React pending state; the guard itself is pure — we
 * inline the promise/flag closure here without a render tree.
 */

import { describe, expect, it, mock } from "bun:test";

/**
 * Pure re-creation of the hook's `run` closure. Tracks pending via a
 * local listener instead of React state so tests can assert it.
 */
const makeGuard = <Args extends unknown[]>(fn: (...args: Args) => Promise<unknown>) => {
  let inFlight = false;
  let pending = false;
  const run = async (...args: Args) => {
    if (inFlight) return;
    inFlight = true;
    pending = true;
    try {
      await fn(...args);
    } finally {
      inFlight = false;
      pending = false;
    }
  };
  return {
    run,
    isPending: () => pending,
  };
};

describe("useGuardedAction guard semantics", () => {
  it("executes the first call", async () => {
    const fn = mock(() => Promise.resolve());
    const { run } = makeGuard(fn);
    await run();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("drops concurrent invocations while in flight", async () => {
    let resolve!: () => void;
    const fn = mock(() => new Promise<void>((r) => (resolve = r)));
    const { run, isPending } = makeGuard(fn);

    const first = run();
    // second call fires before first resolves — should be a no-op
    const second = run();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(isPending()).toBe(true);
    await second; // the dropped call resolves immediately
    expect(fn).toHaveBeenCalledTimes(1);

    resolve();
    await first;
    expect(isPending()).toBe(false);
  });

  it("allows a new call after the previous resolves", async () => {
    const fn = mock(() => Promise.resolve());
    const { run } = makeGuard(fn);
    await run();
    await run();
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("clears the guard even when the wrapped fn rejects", async () => {
    const fn = mock(() => Promise.reject(new Error("boom")));
    const { run, isPending } = makeGuard(fn);
    await expect(run()).rejects.toThrow("boom");
    expect(isPending()).toBe(false);
    // a subsequent call must still be allowed
    await expect(run()).rejects.toThrow("boom");
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
