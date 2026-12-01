/**
 * A chat belongs to its project's team — the team that pays for and sees it —
 * even when a collaborator from another team starts it. Two Studios sharing a
 * project later depend on this row never carrying the caller's personal team.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type Redis from "ioredis";
import type { ServerInstance } from "@/api/server.ts";
import { cleanupAuth, getTestPool, isDbReachable, type PgPool, teardownPool } from "../../__tests__/setup.ts";

process.env.OPENROUTER_API_KEY ??= "test-openrouter-key";
const DB_AVAILABLE = await isDbReachable();
const previousSkip = process.env.SKIP_EMAIL_VERIFICATION;

let pool: PgPool;
let redis: Redis;
let srv: ServerInstance;

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return await srv.server.fetch(
    new Request(`http://localhost${path}`, {
      ...init,
      headers: { "Content-Type": "application/json", ...(init.headers ?? {}) },
    }),
  );
}

async function signUp(name: string): Promise<{ token: string; userId: string; teamId: string }> {
  const email = `${name}-${crypto.randomUUID()}@example.test`;
  const res = await call("/auth/register", {
    method: "POST",
    body: JSON.stringify({ name, email, password: "TeamPass1!" }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { token: string; user: { id: string } };
  const row = await pool.query<{ team_id: string }>(`SELECT team_id FROM users WHERE id = $1`, [body.user.id]);
  return { token: body.token, userId: body.user.id, teamId: row.rows[0]!.team_id };
}

beforeAll(async () => {
  if (!DB_AVAILABLE) return;
  process.env.SKIP_EMAIL_VERIFICATION = "true";
  pool = await getTestPool();
  const IORedis = (await import("ioredis")).default;
  redis = new IORedis(process.env.REDIS_URL ?? "redis://localhost:6379", { lazyConnect: true });
  await redis.connect();
  const { createServer } = await import("../server.ts");
  const stub = { emit: async () => {}, subscribe: () => () => {}, shutdown: async () => {} } as never;
  srv = createServer({
    pool,
    redis,
    eventBus: stub,
    eventStore: { append: async () => {}, getEvents: async () => [] } as never,
    port: 0,
  });
});

afterAll(async () => {
  if (!DB_AVAILABLE) return;
  srv.server.stop(true);
  await pool.query(`DELETE FROM tasks WHERE title = 'cross-team chat'`);
  await cleanupAuth(pool);
  redis.disconnect();
  await teardownPool();
  if (previousSkip === undefined) delete process.env.SKIP_EMAIL_VERIFICATION;
  else process.env.SKIP_EMAIL_VERIFICATION = previousSkip;
});

describe.skipIf(!DB_AVAILABLE)("tasks.team_id", () => {
  test("a collaborator from another team starts a chat: the task carries the project's team", async () => {
    const owner = await signUp("owner");
    const collaborator = await signUp("collaborator");
    expect(collaborator.teamId).not.toBe(owner.teamId);

    const project = await pool.query<{ id: string }>(
      `INSERT INTO projects (team_id, name, slug, created_by) VALUES ($1, 'Shared project', $3, $2) RETURNING id`,
      [owner.teamId, owner.userId, `shared-${crypto.randomUUID()}`],
    );
    const projectId = project.rows[0]!.id;
    // A collaborator must also belong to the project's team; their current team stays their own.
    await pool.query(`INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'member')`, [
      collaborator.userId,
      owner.teamId,
    ]);
    await pool.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'editor')`, [
      projectId,
      collaborator.userId,
    ]);

    const res = await call("/tasks", {
      method: "POST",
      headers: { Authorization: `Bearer ${collaborator.token}` },
      body: JSON.stringify({ title: "cross-team chat", projectId }),
    });
    expect(res.status).toBe(201);
    const task = (await res.json()) as { id: string };

    const row = await pool.query<{ team_id: string }>(`SELECT team_id FROM tasks WHERE id = $1`, [task.id]);
    expect(row.rows[0]?.team_id).toBe(owner.teamId);
  });
});
