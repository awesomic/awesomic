/**
 * Tests for withExportLock — same-process coalescing primitive.
 *
 * Invariants:
 *   - Concurrent callers with the same key share the in-flight Promise.
 *   - Different keys do not interfere.
 *   - Lock entry is cleaned up after settle (success or failure) so the next
 *     caller with the same key gets a fresh worker invocation.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { clearInflightForTesting, withExportLock } from "../coalesce.ts";

afterEach(() => {
  clearInflightForTesting();
});

describe("withExportLock", () => {
  it("invokes the worker once and returns its result", async () => {
    let calls = 0;
    const result = await withExportLock("k1", async () => {
      calls += 1;
      return 42;
    });
    expect(result).toBe(42);
    expect(calls).toBe(1);
  });

  it("coalesces concurrent calls with the same key — worker fires once", async () => {
    let calls = 0;
    // Deferred-style ref: the closure captures `deferred.resolve` and rebinds
    // it inside the worker. Typed as a callable to avoid TS's "never" narrowing
    // for variables only assigned inside a callback.
    const deferred: { resolve: (v: number) => void } = { resolve: () => {} };
    const worker = () =>
      new Promise<number>((res) => {
        calls += 1;
        deferred.resolve = res;
      });

    const a = withExportLock("dup", worker);
    const b = withExportLock("dup", worker);
    const c = withExportLock("dup", worker);

    expect(calls).toBe(1);
    // Wait one microtask so the worker promise has a chance to register `res`.
    await Promise.resolve();
    deferred.resolve(7);

    const [ra, rb, rc] = await Promise.all([a, b, c]);
    expect(ra).toBe(7);
    expect(rb).toBe(7);
    expect(rc).toBe(7);
  });

  it("does not coalesce across different keys", async () => {
    let aCalls = 0;
    let bCalls = 0;
    const [ra, rb] = await Promise.all([
      withExportLock("a", async () => {
        aCalls += 1;
        return "A";
      }),
      withExportLock("b", async () => {
        bCalls += 1;
        return "B";
      }),
    ]);
    expect(ra).toBe("A");
    expect(rb).toBe("B");
    expect(aCalls).toBe(1);
    expect(bCalls).toBe(1);
  });

  it("releases the lock after the worker settles — next call re-runs", async () => {
    let calls = 0;
    const r1 = await withExportLock("seq", async () => {
      calls += 1;
      return 1;
    });
    const r2 = await withExportLock("seq", async () => {
      calls += 1;
      return 2;
    });
    expect(r1).toBe(1);
    expect(r2).toBe(2);
    expect(calls).toBe(2);
  });

  it("releases the lock after a worker rejection", async () => {
    let calls = 0;
    await expect(
      withExportLock("err", async () => {
        calls += 1;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    // Lock cleared — next call must invoke the worker, not reuse the rejected promise.
    const r = await withExportLock("err", async () => {
      calls += 1;
      return "ok";
    });
    expect(r).toBe("ok");
    expect(calls).toBe(2);
  });

  it("propagates the rejection to all coalesced waiters", async () => {
    const deferred: { reject: (e: Error) => void } = { reject: () => {} };
    const worker = () =>
      new Promise<number>((_res, rej) => {
        deferred.reject = rej;
      });

    // Attach catch handlers eagerly so neither promise is "unhandled" between
    // the reject() call and the awaited assertion below.
    const a = withExportLock("rj", worker).catch((e: unknown) => e);
    const b = withExportLock("rj", worker).catch((e: unknown) => e);

    await Promise.resolve();
    deferred.reject(new Error("fail"));

    const [ra, rb] = await Promise.all([a, b]);
    expect(ra).toBeInstanceOf(Error);
    expect(rb).toBeInstanceOf(Error);
    expect((ra as Error).message).toBe("fail");
    expect((rb as Error).message).toBe("fail");
  });
});
