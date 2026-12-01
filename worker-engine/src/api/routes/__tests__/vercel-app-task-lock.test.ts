import { describe, expect, test } from "bun:test";
import {
  VercelAppTaskBusyError,
  type VercelAppTaskLockClient,
  withVercelAppTaskLock,
} from "../vercel-app-task-lock.ts";

const TASK_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function clientWithUnlock(input: { unlock: () => Promise<{ rows: Array<{ unlocked?: unknown }> }> }): {
  client: VercelAppTaskLockClient;
  releases: boolean[];
} {
  const releases: boolean[] = [];
  let queryCount = 0;
  return {
    client: {
      async query() {
        queryCount += 1;
        if (queryCount === 1) return { rows: [{ acquired: true }] };
        return input.unlock();
      },
      release(destroy = false) {
        releases.push(destroy);
      },
    },
    releases,
  };
}

describe("withVercelAppTaskLock", () => {
  test("is busy when every lock connection is taken by another app operation", async () => {
    let operated = false;
    await expect(
      withVercelAppTaskLock({
        pool: {
          connect: async () => {
            // pg-pool's queued-acquire timeout (see isPoolAcquireTimeout)
            throw new Error("timeout exceeded when trying to connect");
          },
        },
        taskId: TASK_ID,
        operation: async () => {
          operated = true;
        },
      }),
    ).rejects.toBeInstanceOf(VercelAppTaskBusyError);
    expect(operated).toBe(false);
  });

  test("returns busy without running the operation or holding a pooled connection", async () => {
    const releases: boolean[] = [];
    let operated = false;
    const client: VercelAppTaskLockClient = {
      async query(sql) {
        expect(sql).toContain("pg_try_advisory_lock");
        return { rows: [{ acquired: false }] };
      },
      release(destroy = false) {
        releases.push(destroy);
      },
    };

    await expect(
      withVercelAppTaskLock({
        pool: { connect: async () => client },
        taskId: TASK_ID,
        operation: async () => {
          operated = true;
        },
      }),
    ).rejects.toBeInstanceOf(VercelAppTaskBusyError);
    expect(operated).toBe(false);
    expect(releases).toEqual([false]);
  });

  test("preserves a successful operation when unlock throws and destroys the session", async () => {
    const unlockError = new Error("unlock unavailable");
    const { client, releases } = clientWithUnlock({
      unlock: async () => {
        throw unlockError;
      },
    });

    await expect(
      withVercelAppTaskLock({
        pool: { connect: async () => client },
        taskId: TASK_ID,
        operation: async () => "started",
      }),
    ).resolves.toBe("started");
    expect(releases).toEqual([true]);
  });

  test("preserves a successful operation when unlock is not confirmed and destroys the session", async () => {
    const { client, releases } = clientWithUnlock({ unlock: async () => ({ rows: [{ unlocked: false }] }) });

    await expect(
      withVercelAppTaskLock({
        pool: { connect: async () => client },
        taskId: TASK_ID,
        operation: async () => "stopped",
      }),
    ).resolves.toBe("stopped");
    expect(releases).toEqual([true]);
  });

  test("preserves an operation failure after a confirmed unlock", async () => {
    const operationError = new Error("provider failed");
    const { client, releases } = clientWithUnlock({ unlock: async () => ({ rows: [{ unlocked: true }] }) });

    await expect(
      withVercelAppTaskLock({
        pool: { connect: async () => client },
        taskId: TASK_ID,
        operation: async () => {
          throw operationError;
        },
      }),
    ).rejects.toBe(operationError);
    expect(releases).toEqual([false]);
  });

  test("aggregates operation and unlock failures", async () => {
    const operationError = new Error("provider failed");
    const unlockError = new Error("unlock unavailable");
    const { client, releases } = clientWithUnlock({
      unlock: async () => {
        throw unlockError;
      },
    });

    await expect(
      withVercelAppTaskLock({
        pool: { connect: async () => client },
        taskId: TASK_ID,
        operation: async () => {
          throw operationError;
        },
      }),
    ).rejects.toMatchObject({ errors: [operationError, unlockError] });
    expect(releases).toEqual([true]);
  });
});
