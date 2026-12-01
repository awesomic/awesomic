import { describe, expect, jest, test } from "bun:test";
import {
  closeRuntimeTurnLockPool,
  RUNTIME_TURN_LOCK_POOL_CLOSE_TIMEOUT_MS,
  RUNTIME_TURN_LOCK_POOL_CONNECTION_TIMEOUT_MS,
  RUNTIME_TURN_LOCK_POOL_IDLE_TIMEOUT_MS,
  RuntimeTurnLockPoolCloseResult,
  runtimeTurnLockPoolOptions,
} from "../runtime-turn-lock-pool.ts";

describe("runtime turn lock pool", () => {
  test("bounds dedicated capacity to the worker in-flight turn ceiling", () => {
    expect(runtimeTurnLockPoolOptions("postgres://test", 0)).toEqual({
      connectionString: "postgres://test",
      max: 1,
      idleTimeoutMillis: RUNTIME_TURN_LOCK_POOL_IDLE_TIMEOUT_MS,
      connectionTimeoutMillis: RUNTIME_TURN_LOCK_POOL_CONNECTION_TIMEOUT_MS,
    });
    expect(runtimeTurnLockPoolOptions("postgres://test", 7).max).toBe(7);
  });

  test("awaits a normal pool close and reports the named closed result", async () => {
    const order: string[] = [];
    const close = closeRuntimeTurnLockPool({
      end: async () => {
        order.push("end-start");
        await Promise.resolve();
        order.push("end-finish");
      },
    });
    order.push("helper-returned");

    await expect(close).resolves.toBe(RuntimeTurnLockPoolCloseResult.Closed);
    expect(order).toEqual(["end-start", "helper-returned", "end-finish"]);
  });

  test("bounds a retained checked-out advisory lease without releasing unsafe ownership", async () => {
    jest.useFakeTimers();
    try {
      let releaseCalls = 0;
      let closeSettled = false;
      const retainedPool = {
        end: () => new Promise<never>(() => undefined),
        release: () => {
          releaseCalls += 1;
        },
      };
      const close = closeRuntimeTurnLockPool(retainedPool).then((result) => {
        closeSettled = true;
        return result;
      });

      await Promise.resolve();
      expect(closeSettled).toBe(false);
      jest.advanceTimersByTime(RUNTIME_TURN_LOCK_POOL_CLOSE_TIMEOUT_MS - 1);
      await Promise.resolve();
      expect(closeSettled).toBe(false);

      jest.advanceTimersByTime(1);
      await expect(close).resolves.toBe(RuntimeTurnLockPoolCloseResult.TimedOut);
      expect(releaseCalls).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test("surfaces a pool close error before the timeout so shutdown can log it", async () => {
    await expect(
      closeRuntimeTurnLockPool({
        end: async () => {
          throw new Error("synthetic close failure");
        },
      }),
    ).rejects.toThrow("synthetic close failure");
  });

  test("pins the close result wire values", () => {
    expect(RuntimeTurnLockPoolCloseResult).toEqual({
      Closed: "closed",
      TimedOut: "timed_out",
    });
    expect(RUNTIME_TURN_LOCK_POOL_CLOSE_TIMEOUT_MS).toBeLessThan(30_000);
  });
});
