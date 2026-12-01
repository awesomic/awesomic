import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { createMemoryHandlers } from "../memory.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const ID = "22222222-2222-4222-8222-222222222222";

const ctx: AuthContext = {
  userId: USER,
  email: "memory@example.test",
  name: "Memory test",
  userRole: "user",
  sessionToken: "test",
  teamId: null,
  teamName: null,
  teamRole: null,
};

function patch(body: unknown, revision?: number): Request {
  return new Request(`http://x/memory/${ID}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      ...(revision === undefined ? {} : { "If-Match": String(revision) }),
    },
    body: JSON.stringify(body),
  });
}

describe("memory routes", () => {
  test("rejects malformed PATCH payloads before any persistence call", async () => {
    const pool = {
      connect: async () => {
        throw new Error("must not persist");
      },
    } as unknown as PgPool;
    const handlers = createMemoryHandlers(pool);

    for (const body of [{}, { content: null }, { category: [] }, { content: "ok", other: true }]) {
      const response = await handlers.update(patch(body), ctx, ID);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "invalid_memory_request" });
    }
  });

  test("rejects invalid ids without disclosing whether another user owns a record", async () => {
    const pool = {} as PgPool;
    const response = await createMemoryHandlers(pool).update(patch({ category: "topics" }), ctx, "not-a-uuid");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ code: "memory_not_found" });
  });

  test("requires the aggregate revision and returns the current state for a stale write", async () => {
    const client = {
      query: async (sql: string) => {
        if (sql === "BEGIN" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
        if (sql.includes("SELECT id FROM users")) return { rows: [{ id: USER }], rowCount: 1 };
        if (sql.startsWith("INSERT INTO personal_memory_state")) return { rows: [], rowCount: 0 };
        if (sql.includes("SELECT revision FROM personal_memory_state")) return { rows: [{ revision: 7 }], rowCount: 1 };
        throw new Error(`unexpected query: ${sql}`);
      },
      release() {},
    };
    const handlers = createMemoryHandlers({ connect: async () => client } as unknown as PgPool);

    const missing = await handlers.update(patch({ content: "new" }), ctx, ID);
    expect(missing.status).toBe(428);
    expect(await missing.json()).toEqual({ code: "memory_revision_required", current_revision: 7 });
    const stale = await handlers.update(patch({ content: "new" }, 6), ctx, ID);
    expect(stale.status).toBe(412);
    expect(await stale.json()).toEqual({ code: "memory_revision_conflict", current_revision: 7 });
  });

  test("serves and updates only the authenticated user's closed refresh settings", async () => {
    const row = {
      user_id: USER,
      enabled: true,
      timezone: "America/Los_Angeles",
      timezone_initialized_at: null,
      window_start_minute: 120,
      provider: "anthropic",
      model: "claude-haiku-5-5",
      monthly_cap_usd: "0.200000",
      per_run_cap_usd: "0.010000",
      consecutive_failures: 0,
      paused_reason: null,
      last_status: null,
      last_started_at: null,
      last_finished_at: null,
    };
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      async query(sql: string, params: unknown[] = []) {
        calls.push({ sql, params });
        if (sql.includes("INSERT INTO personal_memory_refresh_settings")) return { rows: [], rowCount: 0 };
        if (sql.includes("FROM personal_memory_refresh_settings")) return { rows: [row], rowCount: 1 };
        if (sql.includes("UPDATE personal_memory_refresh_settings")) {
          return { rows: [{ ...row, enabled: false }], rowCount: 1 };
        }
        throw new Error(`unexpected query: ${sql}`);
      },
    } as unknown as PgPool;
    const handlers = createMemoryHandlers(pool);

    const get = await handlers.getRefreshSettings(new Request("http://x/memory/refresh-settings"), ctx);
    expect(await get.json()).toMatchObject({ enabled: true, provider: "anthropic", monthly_cap_usd: 0.2 });
    const update = await handlers.updateRefreshSettings(
      new Request("http://x/memory/refresh-settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: false, timezone: "America/Los_Angeles" }),
      }),
      ctx,
    );
    expect(await update.json()).toMatchObject({ enabled: false });
    expect(calls.every(({ params }) => params[0] === USER)).toBe(true);
    expect(calls.find(({ sql }) => sql.includes("UPDATE personal_memory_refresh_settings"))?.sql).toContain(
      "timezone_initialized_at = CASE WHEN $3::text IS NOT NULL THEN NOW()",
    );

    const invalid = await handlers.updateRefreshSettings(
      new Request("http://x/memory/refresh-settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "claude" }),
      }),
      ctx,
    );
    expect(invalid.status).toBe(400);
  });
});
