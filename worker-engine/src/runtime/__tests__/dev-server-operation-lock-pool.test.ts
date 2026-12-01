import { describe, expect, test } from "bun:test";
import {
  closeDevServerOperationLockPool,
  DEV_SERVER_OPERATION_LOCK_POOL_CONNECTION_TIMEOUT_MS,
  DEV_SERVER_OPERATION_LOCK_POOL_IDLE_TIMEOUT_MS,
  devServerOperationLockPoolOptions,
} from "../dev-server-operation-lock-pool.ts";

describe("dev-server operation lock pool", () => {
  test("reserves one lock connection per possible concurrent operation", () => {
    expect(devServerOperationLockPoolOptions("postgres://test", 0)).toEqual({
      connectionString: "postgres://test",
      max: 1,
      idleTimeoutMillis: DEV_SERVER_OPERATION_LOCK_POOL_IDLE_TIMEOUT_MS,
      connectionTimeoutMillis: DEV_SERVER_OPERATION_LOCK_POOL_CONNECTION_TIMEOUT_MS,
    });
    expect(devServerOperationLockPoolOptions("postgres://test", 7).max).toBe(7);
  });

  test("awaits shutdown of the dedicated pool", async () => {
    const order: string[] = [];
    const close = closeDevServerOperationLockPool({
      end: async () => {
        order.push("end-start");
        await Promise.resolve();
        order.push("end-finish");
      },
    });
    order.push("helper-returned");

    await close;
    expect(order).toEqual(["end-start", "helper-returned", "end-finish"]);
  });

  test("surfaces shutdown errors for the owner to log", async () => {
    await expect(
      closeDevServerOperationLockPool({
        end: async () => {
          throw new Error("synthetic close failure");
        },
      }),
    ).rejects.toThrow("synthetic close failure");
  });
});
