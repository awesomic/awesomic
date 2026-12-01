import { describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createMemoryHandlers } from "@/api/routes/memory.ts";

const DB_REACHABLE = await (async () => {
  if (!(await isDbReachable())) return false;
  try {
    const pool = await getTestPool();
    await pool.query("SELECT source_kind, revision FROM personal_memory LIMIT 0");
    return true;
  } catch {
    return false;
  }
})();

async function syntheticUser() {
  const pool = await getTestPool();
  const user = await pool.query<{ id: string }>(
    "INSERT INTO users (email, password_hash, name, email_verified) VALUES ($1, 'synthetic-memory-test', 'Memory Test', TRUE) RETURNING id",
    [`memory-add-${crypto.randomUUID()}@example.test`],
  );
  const userId = user.rows[0]?.id;
  if (!userId) throw new Error("synthetic memory user was not created");
  const ctx: AuthContext = {
    userId,
    email: "memory-add@example.test",
    name: "Memory Test",
    userRole: "user",
    sessionToken: "test",
    teamId: null,
    teamName: null,
    teamRole: null,
  };
  return { pool, userId, ctx, handlers: createMemoryHandlers(pool) };
}

function post(body: unknown): Request {
  return new Request("http://x/memory", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe.skipIf(!DB_REACHABLE)("adding Memory by hand on the Memory page", () => {
  test("saves the item as written in Settings and lists it with a new revision", async () => {
    const { pool, userId, ctx, handlers } = await syntheticUser();
    try {
      const created = await handlers.create(
        post({ category: "preferences", content: "  Dark theme, Inter font " }),
        ctx,
      );
      expect(created.status).toBe(201);
      const body = (await created.json()) as { item: { content: string; source_kind: string }; revision: number };
      expect(body.item).toMatchObject({ content: "Dark theme, Inter font", source_kind: "manual_edit" });
      expect(created.headers.get("ETag")).toBe(`"${body.revision}"`);

      const listed = (await (await handlers.list(new Request("http://x/memory"), ctx)).json()) as {
        items: { content: string }[];
        revision: number;
      };
      expect(listed.items.map((item) => item.content)).toEqual(["Dark theme, Inter font"]);
      expect(listed.revision).toBe(body.revision);
    } finally {
      await pool.query("DELETE FROM users WHERE id=$1", [userId]);
    }
  });

  test("refuses the same text twice in one category instead of storing a copy", async () => {
    const { pool, userId, ctx, handlers } = await syntheticUser();
    try {
      expect((await handlers.create(post({ category: "profile", content: "Designer in Kyiv" }), ctx)).status).toBe(201);
      const repeated = await handlers.create(post({ category: "profile", content: "Designer in Kyiv" }), ctx);
      expect(repeated.status).toBe(409);
      expect(await repeated.json()).toEqual({ code: "memory_duplicate" });
      const count = await pool.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM personal_memory WHERE user_id=$1 AND retired_at IS NULL",
        [userId],
      );
      expect(count.rows[0]?.count).toBe("1");
    } finally {
      await pool.query("DELETE FROM users WHERE id=$1", [userId]);
    }
  });

  test("rejects a malformed item before anything is written", async () => {
    const { pool, userId, ctx, handlers } = await syntheticUser();
    try {
      for (const body of [
        {},
        { category: "unknown", content: "x" },
        { category: "topics" },
        { category: "topics", content: 7 },
        { category: "topics", content: "   " },
        { category: "topics", content: "ok", source_kind: "daily_refresh" },
      ]) {
        const response = await handlers.create(post(body), ctx);
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ code: "invalid_memory_request" });
      }
      const count = await pool.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM personal_memory WHERE user_id=$1",
        [userId],
      );
      expect(count.rows[0]?.count).toBe("0");
    } finally {
      await pool.query("DELETE FROM users WHERE id=$1", [userId]);
    }
  });
});
