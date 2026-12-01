import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import type { AuthContext } from "../auth.ts";
import { createAuthMiddleware } from "../auth.ts";
import { ACTIVITY_WRITE_INTERVAL_MS, createUserActivityRecorder } from "../user-activity.ts";

const DAY = Date.parse("2026-10-23T10:00:00Z");

function context(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    userId: "user-1",
    email: "a@example.com",
    name: "A",
    userRole: "user",
    sessionToken: "token",
    teamId: "team-1",
    teamName: "Team",
    teamRole: "owner",
    impersonatedByUserId: null,
    isCanary: false,
    ...overrides,
  };
}

function harness(maxKeys?: number) {
  let clock = DAY;
  const writes: unknown[][] = [];
  const pool = {
    query: async (_sql: string, params: unknown[]) => {
      writes.push(params);
      return { rows: [] };
    },
  } as unknown as Pick<PgPool, "query">;
  const warnings: string[] = [];
  const record = createUserActivityRecorder({
    now: () => clock,
    maxKeys,
    log: { warn: (msg: string) => warnings.push(msg) },
  });
  return {
    writes,
    warnings,
    record: (ctx = context(), p: Pick<PgPool, "query"> = pool) => record(p, ctx),
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("recordUserActivity", () => {
  test("writes the day's row once per interval, again after it, and anew on the next UTC day", () => {
    const h = harness();
    h.record();
    expect(h.writes).toEqual([["user-1", "team-1", "2026-10-23T10:00:00.000Z"]]);

    h.advance(ACTIVITY_WRITE_INTERVAL_MS - 1);
    h.record();
    expect(h.writes).toHaveLength(1);

    h.advance(1);
    h.record();
    expect(h.writes.at(-1)).toEqual(["user-1", "team-1", "2026-10-23T10:15:00.000Z"]);

    h.advance(14 * 60 * 60_000); // 2026-10-24T00:15Z
    h.record();
    expect(h.writes.at(-1)).toEqual(["user-1", "team-1", "2026-10-24T00:15:00.000Z"]);
    expect(h.writes).toHaveLength(3);
  });

  test("the throttle map never holds more than maxKeys, dropping the oldest first", () => {
    const h = harness(2);
    h.record(context({ userId: "a" }));
    h.record(context({ userId: "b" }));
    h.record(context({ userId: "c" }));
    expect(h.writes).toHaveLength(3);
    h.record(context({ userId: "c" }));
    h.record(context({ userId: "b" }));
    expect(h.writes).toHaveLength(3);
    h.record(context({ userId: "a" })); // evicted, so it writes again
    expect(h.writes).toHaveLength(4);
  });

  test("impersonated, canary and anonymous contexts never write", () => {
    const h = harness();
    h.record(context({ impersonatedByUserId: "admin-1" }));
    h.record(context({ isCanary: true }));
    h.record(context({ userId: "" }));
    expect(h.writes).toEqual([]);
  });

  test("a failing write does not fail the request", async () => {
    const userId = randomUUID();
    let activityWrites = 0;
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("user_daily_activity")) {
          activityWrites++;
          throw new Error("db down");
        }
        return {
          rows: [
            {
              user_id: userId,
              email: "b@example.com",
              name: "B",
              user_role: "user",
              avatar_url: null,
              team_id: null,
              team_name: null,
              team_role: null,
              impersonated_by_user_id: null,
              refresh_eligible: false,
            },
          ],
        };
      },
    } as unknown as PgPool;
    const { withAuth } = createAuthMiddleware(pool);
    const res = await withAuth(async () => new Response("ok", { status: 200 }))(
      new Request("http://localhost/tasks", { headers: { Authorization: "Bearer session-token" } }),
    );
    expect(res.status).toBe(200);
    expect(activityWrites).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 0)); // the rejected write settles without escaping
  });
});
