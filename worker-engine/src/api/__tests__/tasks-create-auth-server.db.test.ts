/**
 * `POST /tasks` authenticates like every other `withAuth` route (#4313): a
 * Marketplace SSO or social sign-in leaves only the httpOnly session cookie,
 * and that cookie alone must start a chat. A cookie-authenticated write still
 * goes through the cross-site write guard in front of every route.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { fetchInProcess } from "@/__tests__/in-process-fetch.ts";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { createServer, type ServerDeps } from "../server.ts";

const DB_AVAILABLE = await isDbReachable();
const ORIGINAL_OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;

describe.skipIf(!DB_AVAILABLE)("POST /tasks authentication (real PostgreSQL)", () => {
  let pool: PgPool;
  let server: ReturnType<typeof createServer>;
  const userId = randomUUID();
  const token = `tasks-create-${randomUUID()}`;

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query("INSERT INTO users (id, email, name, email_verified) VALUES ($1, $2, 'Ana Lima', TRUE)", [
      userId,
      `${userId}@tasks-create-auth.test`,
    ]);
    await pool.query("INSERT INTO sessions (user_id, token) VALUES ($1, $2)", [userId, token]);
    process.env.OPENROUTER_API_KEY ||= "test-openrouter-key";
    server = createServer({
      pool: pool as unknown as ServerDeps["pool"],
      redis: {} as unknown as ServerDeps["redis"],
      eventBus: {
        emit: async () => {},
        subscribe: () => () => {},
        shutdown: async () => {},
      } as unknown as ServerDeps["eventBus"],
      eventStore: { append: async () => {}, getEvents: async () => [] } as unknown as ServerDeps["eventStore"],
      port: 0,
    });
  });

  afterAll(async () => {
    await server?.stop();
    if (ORIGINAL_OPENROUTER_API_KEY === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = ORIGINAL_OPENROUTER_API_KEY;
    await pool.query("DELETE FROM tasks WHERE created_by = $1", [userId]);
    await pool.query("DELETE FROM sessions WHERE user_id = $1", [userId]);
    await pool.query("DELETE FROM users WHERE id = $1", [userId]);
  });

  function createTask(headers: Record<string, string>) {
    return fetchInProcess<{ id?: string; created_by?: string; code?: string }>(server, "/tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ title: "Landing page for my bakery" }),
    });
  }

  test("the session cookie alone creates the task", async () => {
    const res = await createTask({ Cookie: `somic_session=${token}`, "Sec-Fetch-Site": "same-origin" });
    expect(res.status).toBe(201);
    expect(res.body.created_by).toBe(userId);
  });

  test("a Bearer token still creates the task", async () => {
    const res = await createTask({ Authorization: `Bearer ${token}` });
    expect(res.status).toBe(201);
    expect(res.body.created_by).toBe(userId);
  });

  test("no credentials is 401", async () => {
    const res = await createTask({});
    expect(res.status).toBe(401);
  });

  test("a cross-site cookie write is refused before the route", async () => {
    const res = await createTask({
      Cookie: `somic_session=${token}`,
      "Sec-Fetch-Site": "cross-site",
      Origin: "https://evil.test",
    });
    expect(res.status).toBe(403);
    const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM tasks WHERE created_by = $1", [
      userId,
    ]);
    expect(rows[0]?.n).toBe(2);
  });
});
