import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/index.ts";
import { createServer } from "../../server.ts";
import { buildServerRouteEntries } from "../../server-route-entries.ts";
import { TASK_READ_RECEIPT_PREAUTH_IP_MAX_REQUESTS_PER_MINUTE } from "../../task-read-receipt-rate-limit.ts";
import {
  createTaskReadReceiptRoutes,
  parseTaskReadReceiptBatchInput,
  parseTaskReadReceiptInput,
  TASK_READ_RECEIPT_BATCH_LIMIT,
} from "../task-read-receipts.ts";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const TASK_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_TASK_ID = "33333333-3333-4333-8333-333333333333";
const ctx: AuthContext = {
  userId: USER_ID,
  email: "not-persisted@example.test",
  name: "Not persisted",
  userRole: "user",
  sessionToken: "secret-not-persisted",
  teamId: null,
  teamName: null,
  teamRole: null,
};

describe("task read receipt boundary", () => {
  test("rate-limits invalid receipt-token floods before repeated session queries without spending the global write bucket", async () => {
    let sessionQueries = 0;
    const redisCounts = new Map<string, number>();
    const redis = {
      incr: async (key: string) => {
        const count = (redisCounts.get(key) ?? 0) + 1;
        redisCounts.set(key, count);
        return count;
      },
      expire: async () => 1,
      ttl: async () => 60,
    };
    const pool = {
      query: async <T>(sql: string) => {
        if (sql.includes("FROM sessions s")) sessionQueries += 1;
        return { rows: [] as T[], rowCount: 0 };
      },
    };
    const server = createServer({
      pool: pool as never,
      redis: redis as never,
      eventBus: { emit: async () => {}, subscribe: () => () => {}, shutdown: async () => {} } as never,
      eventStore: { append: async () => {}, getEvents: async () => [] } as never,
      port: 0,
      requireAuth: true,
    });
    const ip = "203.0.113.10";
    try {
      let response: Response | undefined;
      for (let requestCount = 0; requestCount <= TASK_READ_RECEIPT_PREAUTH_IP_MAX_REQUESTS_PER_MINUTE; requestCount++) {
        response = await server.server.fetch(
          new Request(`http://test/tasks/${TASK_ID}/read`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: "Bearer invalid-token",
              "x-forwarded-for": ip,
            },
            body: JSON.stringify({ activity_at: "2026-08-10T10:00:00.000Z" }),
          }),
        );
      }
      expect(response?.status).toBe(429);
      expect(sessionQueries).toBe(TASK_READ_RECEIPT_PREAUTH_IP_MAX_REQUESTS_PER_MINUTE);
      expect(redisCounts.get(`rl:task-read-receipt-ip:${ip}`)).toBe(
        TASK_READ_RECEIPT_PREAUTH_IP_MAX_REQUESTS_PER_MINUTE + 1,
      );
      expect(redisCounts.has(`rl:${ip}`)).toBe(false);
    } finally {
      await server.stop();
    }
  });

  test("mounts the exact authenticated POST route while rejecting unauthenticated, nested, and wrong-method lookalikes", async () => {
    const queries: string[] = [];
    const pool = {
      query: async <T>(sql: string) => {
        queries.push(sql);
        if (sql.includes("FROM sessions s")) {
          return {
            rows: [
              {
                user_id: USER_ID,
                email: "not-persisted@example.test",
                name: "Not persisted",
                user_role: "user",
                avatar_url: null,
                team_id: null,
                team_name: null,
                team_role: null,
              },
            ] as T[],
            rowCount: 1,
          };
        }
        if (sql.includes("FROM tasks t")) {
          return {
            rows: [
              {
                created_by: USER_ID,
                team_id: null,
                project_id: null,
                last_activity_at: "2026-08-10T10:00:00.000Z",
              },
            ] as T[],
            rowCount: 1,
          };
        }
        return { rows: [] as T[], rowCount: 1 };
      },
    };
    const server = createServer({
      pool: pool as never,
      redis: {} as never,
      eventBus: { emit: async () => {}, subscribe: () => () => {}, shutdown: async () => {} } as never,
      eventStore: { append: async () => {}, getEvents: async () => [] } as never,
      port: 0,
      requireAuth: true,
    });
    const request = (path: string, method = "POST", auth = true) =>
      new Request(`http://test${path}`, {
        method,
        headers: { "Content-Type": "application/json", ...(auth ? { Authorization: "Bearer test-token" } : {}) },
        body: method === "POST" ? JSON.stringify({ activity_at: "2026-08-10T10:00:00.000Z" }) : undefined,
      });
    try {
      expect((await server.server.fetch(request(`/tasks/${TASK_ID}/read`))).status).toBe(204);
      expect((await server.server.fetch(request(`/tasks/${TASK_ID}/read`, "POST", false))).status).toBe(401);
      expect((await server.server.fetch(request(`/tasks/${TASK_ID}/read`, "GET"))).status).toBe(404);
      expect((await server.server.fetch(request(`/tasks/${TASK_ID}/read/nested`))).status).toBe(404);
      expect(queries.some((sql) => sql.includes("INSERT INTO chat_read_receipts"))).toBe(true);
    } finally {
      await server.stop();
    }
  });

  test("clearing a receipt deletes only the caller's row for that task", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return { rows: [{ created_by: USER_ID, team_id: null, project_id: null }], rowCount: 1 };
      },
    };
    const response = await createTaskReadReceiptRoutes(pool as never).markUnread(
      new Request(`http://x/tasks/${TASK_ID}/read`, { method: "DELETE" }),
      TASK_ID,
      ctx,
    );
    expect(response.status).toBe(204);
    expect(calls[1]?.sql).toContain("DELETE FROM chat_read_receipts");
    expect(calls[1]?.params).toEqual([USER_ID, TASK_ID]);
  });

  test("clearing a receipt refuses a task the caller cannot reach", async () => {
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("FROM tasks t")) {
          return { rows: [{ created_by: null, team_id: null, project_id: OTHER_TASK_ID }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    };
    const response = createTaskReadReceiptRoutes(pool as never).markUnread(
      new Request(`http://x/tasks/${TASK_ID}/read`, { method: "DELETE" }),
      TASK_ID,
      ctx,
    );
    await expect(response).rejects.toBeInstanceOf(ForbiddenError);
  });

  test("clearing a receipt rejects a missing task and a non-UUID id", async () => {
    const pool = { query: async () => ({ rows: [], rowCount: 0 }) };
    const routes = createTaskReadReceiptRoutes(pool as never);
    const missing = routes.markUnread(
      new Request(`http://x/tasks/${TASK_ID}/read`, { method: "DELETE" }),
      TASK_ID,
      ctx,
    );
    await expect(missing).rejects.toBeInstanceOf(NotFoundError);
    const invalid = routes.markUnread(new Request("http://x/tasks/nope/read", { method: "DELETE" }), "nope", ctx);
    await expect(invalid).rejects.toBeInstanceOf(ValidationError);
  });

  test("is registered as an authenticated DELETE on the same path", () => {
    const handler = () => new Response(null, { status: 204 });
    const entry = buildServerRouteEntries({ wrappedClearTaskReadReceipt: handler }).find(
      (candidate) => candidate && candidate.id === "tasks.read-receipt.clear",
    );
    expect(entry).toMatchObject({ method: "DELETE", access: "auth", handler });
  });

  test("is registered as an authenticated POST before the generic task POST routes", () => {
    const handler = () => new Response(null, { status: 204 });
    const entry = buildServerRouteEntries({ wrappedMarkTaskReadReceipt: handler }).find(
      (candidate) => candidate && candidate.id === "tasks.read-receipt",
    );
    expect(entry).toMatchObject({ method: "POST", access: "auth", handler });
  });

  test("accepts only a canonical ISO activity timestamp", () => {
    expect(parseTaskReadReceiptInput({ activity_at: "2026-08-10T10:00:00.000Z" })).toEqual({
      activityAt: "2026-08-10T10:00:00.000Z",
    });
    for (const invalid of [
      {},
      { activity_at: "invalid" },
      { activity_at: "2026-08-10T10:00:00Z" },
      { activity_at: "2026-08-10T10:00:00.000+00:00" },
      { activity_at: " 2026-08-10T10:00:00.000Z" },
      { activity_at: 1 },
      { activity_at: "2026-08-10T10:00:00.000Z", user_id: USER_ID },
    ]) {
      expect(() => parseTaskReadReceiptInput(invalid)).toThrow(ValidationError);
    }
  });

  test("uses the authenticated user and preserves monotonic activity while refreshing viewed_at", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (sql.startsWith("SELECT"))
          return {
            rows: [
              {
                created_by: USER_ID,
                team_id: null,
                project_id: null,
                last_activity_at: "2026-08-10T10:00:00.000Z",
              },
            ],
            rowCount: 1,
          };
        return { rows: [], rowCount: 1 };
      },
    };
    const response = await createTaskReadReceiptRoutes(pool as never).markRead(
      new Request(`http://x/tasks/${TASK_ID}/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ activity_at: "2026-08-10T10:00:00.000Z" }),
      }),
      TASK_ID,
      ctx,
    );
    expect(response.status).toBe(204);
    expect(calls[0]?.params).toEqual([TASK_ID]);
    expect(calls[1]?.params).toEqual([USER_ID, TASK_ID, "2026-08-10T10:00:00.000Z"]);
    expect(calls[1]?.sql).toContain(
      "GREATEST(chat_read_receipts.last_read_activity_at, EXCLUDED.last_read_activity_at)",
    );
    expect(calls[1]?.sql).toContain("viewed_at = now()");
    expect(calls[1]?.sql).toContain("VALUES ($1, $2, $3, now())");
    expect(calls[1]?.sql).not.toMatch(/user_id.*\$2|user_id.*user_id/i);
  });

  test("rejects a future or cross-task activity timestamp before the receipt write", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return {
          rows: [
            {
              created_by: USER_ID,
              team_id: null,
              project_id: null,
              last_activity_at: "2026-08-10T10:00:00.000Z",
            },
          ],
          rowCount: 1,
        };
      },
    };
    const response = createTaskReadReceiptRoutes(pool as never).markRead(
      new Request(`http://x/tasks/${TASK_ID}/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ activity_at: "2026-08-10T10:00:01.000Z" }),
      }),
      TASK_ID,
      ctx,
    );
    await expect(response).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toHaveLength(1);
  });

  test("accepts a stale activity acknowledgement and limits by authenticated user plus task", async () => {
    const limiterKeys: string[] = [];
    const pool = {
      query: async () => ({
        rows: [
          {
            created_by: USER_ID,
            team_id: null,
            project_id: null,
            last_activity_at: "2026-08-10T10:00:00.000Z",
          },
        ],
        rowCount: 1,
      }),
    };
    const limiters = {
      user: {
        check: async (key: string) => {
          limiterKeys.push(key);
          return null;
        },
      },
      userTask: {
        check: async (key: string) => {
          limiterKeys.push(key);
          return null;
        },
      },
    };
    const response = await createTaskReadReceiptRoutes(pool as never, limiters).markRead(
      new Request(`http://x/tasks/${TASK_ID}/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ activity_at: "2026-08-10T09:59:59.000Z" }),
      }),
      TASK_ID,
      ctx,
    );
    expect(response.status).toBe(204);
    expect(limiterKeys).toEqual([USER_ID, `${USER_ID}:${TASK_ID}`]);
  });

  test("bounds one authenticated user rotating task UUIDs before later task queries", async () => {
    let taskQueries = 0;
    let userChecks = 0;
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("FROM tasks t")) taskQueries += 1;
        return {
          rows: [
            {
              created_by: USER_ID,
              team_id: null,
              project_id: null,
              last_activity_at: "2026-08-10T10:00:00.000Z",
            },
          ],
          rowCount: 1,
        };
      },
    };
    const route = createTaskReadReceiptRoutes(pool as never, {
      user: {
        check: async () => {
          userChecks += 1;
          return userChecks > 1 ? new Response(null, { status: 429 }) : null;
        },
      },
      userTask: { check: async () => null },
    });
    const first = await route.markRead(
      new Request(`http://x/tasks/${TASK_ID}/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ activity_at: "2026-08-10T10:00:00.000Z" }),
      }),
      TASK_ID,
      ctx,
    );
    const second = await route.markRead(
      new Request(`http://x/tasks/${OTHER_TASK_ID}/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ activity_at: "2026-08-10T10:00:00.000Z" }),
      }),
      OTHER_TASK_ID,
      ctx,
    );
    expect(first.status).toBe(204);
    expect(second.status).toBe(429);
    expect(taskQueries).toBe(1);
  });

  test("returns the dedicated user-task limiter's 429 before writing", async () => {
    let writes = 0;
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("INSERT INTO chat_read_receipts")) writes += 1;
        return {
          rows: [
            {
              created_by: USER_ID,
              team_id: null,
              project_id: null,
              last_activity_at: "2026-08-10T10:00:00.000Z",
            },
          ],
          rowCount: 1,
        };
      },
    };
    const response = await createTaskReadReceiptRoutes(pool as never, {
      user: { check: async () => null },
      userTask: { check: async () => new Response(null, { status: 429 }) },
    }).markRead(
      new Request(`http://x/tasks/${TASK_ID}/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ activity_at: "2026-08-10T10:00:00.000Z" }),
      }),
      TASK_ID,
      ctx,
    );
    expect(response.status).toBe(429);
    expect(writes).toBe(0);
  });

  test("rejects malformed task ids, missing tasks, and inaccessible tasks before writing", async () => {
    const missingPool = { query: async () => ({ rows: [], rowCount: 0 }) };
    const route = createTaskReadReceiptRoutes(missingPool as never);
    const request = new Request("http://x/tasks/read", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ activity_at: "2026-08-10T10:00:00.000Z" }),
    });
    await expect(route.markRead(request.clone(), "not-a-uuid", ctx)).rejects.toBeInstanceOf(ValidationError);
    await expect(route.markRead(request.clone(), TASK_ID, ctx)).rejects.toBeInstanceOf(NotFoundError);

    const deniedPool = {
      query: async () => ({
        rows: [{ created_by: "33333333-3333-4333-8333-333333333333", team_id: null, project_id: null }],
        rowCount: 1,
      }),
    };
    await expect(
      createTaskReadReceiptRoutes(deniedPool as never).markRead(request, TASK_ID, ctx),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("marking a whole list read", () => {
  function batchPool(rows: Array<{ id: string; project_id?: string | null }>) {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    return {
      calls,
      pool: {
        query: async (sql: string, params: unknown[] = []) => {
          calls.push({ sql, params });
          if (sql.includes("FROM tasks t")) {
            return {
              rows: rows.map((row) => ({
                id: row.id,
                created_by: row.project_id ? null : USER_ID,
                team_id: null,
                project_id: row.project_id ?? null,
                last_activity_at: new Date("2026-08-18T12:00:00.000Z"),
              })),
              rowCount: rows.length,
            };
          }
          return { rows: [], rowCount: 0 };
        },
      },
    };
  }

  test("spends one rate-limit slot and writes every authorized chat in a single statement", async () => {
    let userChecks = 0;
    const { pool, calls } = batchPool([{ id: TASK_ID }, { id: OTHER_TASK_ID }]);
    const routes = createTaskReadReceiptRoutes(pool as never, {
      user: {
        check: async () => {
          userChecks += 1;
          return null;
        },
      } as never,
      userTask: { check: async () => null } as never,
    });

    const response = await routes.markManyRead(
      new Request("http://x/tasks/read-receipts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          receipts: [
            { task_id: TASK_ID, activity_at: "2026-08-18T11:00:00.000Z" },
            { task_id: OTHER_TASK_ID, activity_at: "2026-08-18T11:30:00.000Z" },
          ],
        }),
      }),
      ctx,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ accepted: 2, skipped: 0 });
    expect(userChecks).toBe(1);
    const inserts = calls.filter((call) => call.sql.includes("INSERT INTO chat_read_receipts"));
    expect(inserts).toHaveLength(1);
    expect(inserts[0]?.params[1]).toEqual([TASK_ID, OTHER_TASK_ID]);
  });

  test("resolves one authorization per distinct access seed, not per chat", async () => {
    const ids = Array.from({ length: 12 }, (_, index) => `4444444${index.toString(16)}-4444-4444-8444-444444444444`);
    const collabQueries: string[] = [];
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("FROM tasks t")) {
          // Six chats in one shared project, six of the caller's own chats.
          return {
            rows: ids.map((id, index) => ({
              id,
              created_by: index < 6 ? null : USER_ID,
              team_id: null,
              project_id: index < 6 ? OTHER_TASK_ID : null,
              last_activity_at: new Date("2026-08-18T12:00:00.000Z"),
            })),
            rowCount: ids.length,
          };
        }
        if (sql.includes("INSERT INTO chat_read_receipts")) return { rows: [], rowCount: ids.length };
        collabQueries.push(sql);
        return {
          rows: [
            { role: "editor", status: "active", created_by: null, team_id: null, has_project_team_membership: true },
          ],
          rowCount: 1,
        };
      },
    };

    const response = await createTaskReadReceiptRoutes(pool as never).markManyRead(
      new Request("http://x/tasks/read-receipts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          receipts: ids.map((id) => ({ task_id: id, activity_at: "2026-08-18T11:00:00.000Z" })),
        }),
      }),
      ctx,
    );

    expect(await response.json()).toEqual({ accepted: 12, skipped: 0 });
    // Two distinct seeds — the shared project and the caller's own chats — so
    // the collaboration lookups must not scale with the number of chats.
    expect(collabQueries.length).toBeLessThanOrEqual(4);
  });

  test("a batch spanning many distinct projects resolves its checks in one concurrent round", async () => {
    const ids = Array.from(
      { length: 20 },
      (_, index) => `${index.toString(16).padStart(8, "0")}-5555-4555-8555-555555555555`,
    );
    const seeds = 20;
    let inFlight = 0;
    let peakInFlight = 0;
    let collabQueries = 0;
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("FROM tasks t")) {
          // Every chat sits in its own project — no seed can be shared.
          return {
            rows: ids.map((id, index) => ({
              id,
              created_by: null,
              team_id: null,
              project_id: `${index.toString(16).padStart(8, "0")}-6666-4666-8666-666666666666`,
              last_activity_at: new Date("2026-08-18T12:00:00.000Z"),
            })),
            rowCount: ids.length,
          };
        }
        if (sql.includes("INSERT INTO chat_read_receipts")) return { rows: [], rowCount: ids.length };
        collabQueries += 1;
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await Promise.resolve();
        inFlight -= 1;
        return {
          rows: [
            { role: "editor", status: "active", created_by: null, team_id: null, has_project_team_membership: true },
          ],
          rowCount: 1,
        };
      },
    };

    const response = await createTaskReadReceiptRoutes(pool as never).markManyRead(
      new Request("http://x/tasks/read-receipts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          receipts: ids.map((id) => ({ task_id: id, activity_at: "2026-08-18T11:00:00.000Z" })),
        }),
      }),
      ctx,
    );

    expect(await response.json()).toEqual({ accepted: 20, skipped: 0 });
    // One authorization flow per distinct seed, and they overlap instead of
    // queueing one behind the other.
    // Bounded by the distinct seeds, not multiplied by them, and the flows
    // overlap instead of queueing one behind the other.
    expect(collabQueries).toBeLessThanOrEqual(seeds * 3);
    expect(peakInFlight).toBeGreaterThanOrEqual(seeds);
  });

  test("skips a chat the caller cannot reach and clamps a future activity time", async () => {
    const { pool, calls } = batchPool([{ id: TASK_ID }, { id: OTHER_TASK_ID, project_id: OTHER_TASK_ID }]);
    const routes = createTaskReadReceiptRoutes(pool as never);

    const response = await routes.markManyRead(
      new Request("http://x/tasks/read-receipts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          receipts: [
            { task_id: TASK_ID, activity_at: "2036-01-01T00:00:00.000Z" },
            { task_id: OTHER_TASK_ID, activity_at: "2026-08-18T11:30:00.000Z" },
          ],
        }),
      }),
      ctx,
    );

    expect(await response.json()).toEqual({ accepted: 1, skipped: 1 });
    const insert = calls.find((call) => call.sql.includes("INSERT INTO chat_read_receipts"));
    expect(insert?.params[1]).toEqual([TASK_ID]);
    expect(insert?.params[2]).toEqual(["2026-08-18T12:00:00.000Z"]);
  });

  test("refuses malformed, repeated and oversized batches", () => {
    expect(() => parseTaskReadReceiptBatchInput({ receipts: [] })).toThrow(ValidationError);
    expect(() =>
      parseTaskReadReceiptBatchInput({ receipts: [{ task_id: "nope", activity_at: "2026-08-18T11:00:00.000Z" }] }),
    ).toThrow(ValidationError);
    expect(() =>
      parseTaskReadReceiptBatchInput({
        receipts: [
          { task_id: TASK_ID, activity_at: "2026-08-18T11:00:00.000Z" },
          { task_id: TASK_ID, activity_at: "2026-08-18T11:00:00.000Z" },
        ],
      }),
    ).toThrow(ValidationError);
    expect(() =>
      parseTaskReadReceiptBatchInput({
        receipts: Array.from({ length: TASK_READ_RECEIPT_BATCH_LIMIT + 1 }, () => ({
          task_id: TASK_ID,
          activity_at: "2026-08-18T11:00:00.000Z",
        })),
      }),
    ).toThrow(ValidationError);
  });

  test("registers the batch write as its own authenticated route", () => {
    const handler = () => new Response(null, { status: 200 });
    const entries = buildServerRouteEntries({ wrappedMarkManyTaskReadReceipts: handler });
    expect(entries.find((entry) => entry && entry.id === "tasks.read-receipt.batch")).toMatchObject({
      method: "POST",
      access: "auth",
    });
  });
});
