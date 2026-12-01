import { afterEach, describe, expect, jest, test } from "bun:test";

import type { PgPool } from "@/db/pool.ts";
import { DatabaseError, NotFoundError, UnauthorizedError, WorkerError } from "@/shared/errors.ts";
import { createSseAccessChecks, SSE_ACCESS_RECHECK_INTERVAL_MS, watchSseAccess } from "../sse-access-revalidation.ts";

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

afterEach(() => {
  jest.useRealTimers();
});

describe("watchSseAccess", () => {
  test("closes the stream on the first re-check after access is revoked", async () => {
    jest.useFakeTimers();
    let allowed = true;
    let revoked = 0;
    const stop = watchSseAccess({ check: async () => allowed, onRevoked: () => revoked++, stream: "test" });

    jest.advanceTimersByTime(SSE_ACCESS_RECHECK_INTERVAL_MS);
    await flushMicrotasks();
    expect(revoked).toBe(0);

    allowed = false;
    jest.advanceTimersByTime(SSE_ACCESS_RECHECK_INTERVAL_MS);
    await flushMicrotasks();
    expect(revoked).toBe(1);

    // The watch stopped itself: no repeated revocation callbacks.
    jest.advanceTimersByTime(SSE_ACCESS_RECHECK_INTERVAL_MS * 3);
    await flushMicrotasks();
    expect(revoked).toBe(1);
    stop();
  });

  test("keeps the stream open when the re-check itself fails", async () => {
    jest.useFakeTimers();
    let checks = 0;
    let revoked = 0;
    const stop = watchSseAccess({
      check: async () => {
        checks++;
        throw new Error("connection terminated unexpectedly");
      },
      onRevoked: () => revoked++,
      stream: "test",
    });

    jest.advanceTimersByTime(SSE_ACCESS_RECHECK_INTERVAL_MS * 3);
    await flushMicrotasks();
    expect(checks).toBeGreaterThanOrEqual(1);
    expect(revoked).toBe(0);
    stop();
  });

  test("stop() cancels further checks", async () => {
    jest.useFakeTimers();
    let checks = 0;
    const stop = watchSseAccess({
      check: async () => {
        checks++;
        return true;
      },
      onRevoked: () => {},
      stream: "test",
    });
    stop();
    jest.advanceTimersByTime(SSE_ACCESS_RECHECK_INTERVAL_MS * 3);
    await flushMicrotasks();
    expect(checks).toBe(0);
  });
});

describe("createSseAccessChecks", () => {
  function countingPool(): { pool: PgPool; queries: string[]; fail: { next: boolean } } {
    const queries: string[] = [];
    const fail = { next: false };
    const pool = {
      async query(sql: string) {
        queries.push(sql);
        if (fail.next) {
          fail.next = false;
          throw new Error("db down");
        }
        // No session row → the viewer no longer authenticates → explicit denial.
        return { rows: [] };
      },
    } as unknown as PgPool;
    return { pool, queries, fail };
  }

  const ctx = {
    userId: "u1",
    email: "u1@test.local",
    name: "u1",
    userRole: "user",
    sessionToken: "token-1",
    teamId: "team-1",
    teamName: "team",
    teamRole: "member",
  };

  test("denies a stream whose session no longer authenticates", async () => {
    const { pool } = countingPool();
    const checks = createSseAccessChecks(pool);
    expect(await checks.agentSession(ctx, "s1")()).toBe(false);
    expect(await checks.project(ctx, "p1")()).toBe(false);
    expect(await checks.videoProject(ctx, "v1")()).toBe(false);
  });

  test("concurrent checks on the same session and resource share one lookup; failures are not reused", async () => {
    const { pool, queries, fail } = countingPool();
    const checks = createSseAccessChecks(pool);

    fail.next = true;
    await expect(checks.project(ctx, "p1")()).rejects.toThrow("db down");
    const tabA = checks.project(ctx, "p1");
    const tabB = checks.project(ctx, "p1");
    const before = queries.length;
    await Promise.all([tabA(), tabB()]);
    expect(queries.length - before).toBe(1);
  });

  test("a settled result is never reused: the next tick reads current access", async () => {
    const { pool, queries } = countingPool();
    const check = createSseAccessChecks(pool).project(ctx, "p1");
    await check();
    const before = queries.length;
    await check();
    expect(queries.length - before).toBe(1);
  });
});

describe("agentSession denial classification", () => {
  const ctx = {
    userId: "u1",
    email: "u1@test.local",
    name: "u1",
    userRole: "user",
    sessionToken: "token-1",
    teamId: "team-1",
    teamName: "team",
    teamRole: "member",
  };

  /** A pool whose session lookup succeeds and whose access query throws `failure`. */
  function poolFailingAccessWith(failure: Error): PgPool {
    return {
      async query(sql: string) {
        if (sql.includes("FROM sessions"))
          return { rows: [{ user_id: "u1", email: "u1@test.local", user_role: "user" }] };
        throw failure;
      },
    } as unknown as PgPool;
  }

  async function watch(failure: Error): Promise<{ checkResult: boolean | "threw"; revoked: number }> {
    const check = createSseAccessChecks(poolFailingAccessWith(failure)).agentSession(ctx, "s1");
    const checkResult = await check().catch(() => "threw" as const);
    let revoked = 0;
    const stop = watchSseAccess({ check, onRevoked: () => revoked++, stream: "test", intervalMs: 5 });
    await new Promise((resolve) => setTimeout(resolve, 40));
    stop();
    return { checkResult, revoked };
  }

  test.each([
    ["thread NOT_A_MEMBER 403", new WorkerError("You are not a member of this chat", "NOT_A_MEMBER", 403)],
    ["another coded 403 (VIEW_ONLY)", new WorkerError("You can only view this chat", "VIEW_ONLY", 403)],
    ["UnauthorizedError 401", new UnauthorizedError()],
    ["NotFoundError 404", new NotFoundError("Session", "s1")],
  ])("%s closes the stream", async (_name, failure) => {
    const { checkResult, revoked } = await watch(failure);
    expect(checkResult).toBe(false);
    expect(revoked).toBe(1);
  });

  test.each([
    ["DatabaseError", new DatabaseError("down")],
    ["WorkerError 500", new WorkerError("boom", "INTERNAL", 500)],
    ["plain Error", new Error("connection terminated")],
  ])("%s keeps the stream open", async (_name, failure) => {
    const { checkResult, revoked } = await watch(failure);
    expect(checkResult).toBe("threw");
    expect(revoked).toBe(0);
  });
});
