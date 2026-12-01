/**
 * With email verification skipped, a sign-up has not proven it owns its
 * address, so it must not land inside a team that auto-admits that domain.
 * It still gets its own personal workspace.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type Redis from "ioredis";
import type { ServerInstance } from "@/api/server.ts";
import { createFetchAdapter, type FetchAdapter } from "../../__tests__/in-process-fetch.ts";
import { cleanupAuth, getTestPool, isDbReachable, type PgPool, teardownPool } from "../../__tests__/setup.ts";

process.env.OPENROUTER_API_KEY ??= "test-openrouter-key";
const DB_AVAILABLE = await isDbReachable();
const previousSkip = process.env.SKIP_EMAIL_VERIFICATION;
const DOMAIN = "allowlisted-unverified.example.test";

let pool: PgPool;
let redis: Redis;
let srv: ServerInstance;
let api: FetchAdapter;
let teamId: string;

beforeAll(async () => {
  if (!DB_AVAILABLE) return;
  process.env.SKIP_EMAIL_VERIFICATION = "true";
  pool = await getTestPool();
  const IORedis = (await import("ioredis")).default;
  redis = new IORedis(process.env.REDIS_URL ?? "redis://localhost:6379", { lazyConnect: true });
  await redis.connect();
  const { createServer } = await import("@/api/server.ts");
  const stub = { emit: async () => {}, subscribe: () => () => {}, shutdown: async () => {} } as never;
  srv = createServer({
    pool,
    redis,
    eventBus: stub,
    eventStore: { append: async () => {}, getEvents: async () => [] } as never,
    port: 0,
  });
  api = createFetchAdapter(srv);
  const team = await pool.query<{ id: string }>(
    `INSERT INTO teams (name, slug, domain_allowlist) VALUES ('Allowlisted', $1, ARRAY[$2]) RETURNING id`,
    [`allowlisted-${crypto.randomUUID()}`, DOMAIN],
  );
  teamId = team.rows[0]!.id;
});

afterAll(async () => {
  if (!DB_AVAILABLE) return;
  srv.server.stop(true);
  await cleanupAuth(pool);
  await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
  redis.disconnect();
  await teardownPool();
  if (previousSkip === undefined) delete process.env.SKIP_EMAIL_VERIFICATION;
  else process.env.SKIP_EMAIL_VERIFICATION = previousSkip;
});

describe.skipIf(!DB_AVAILABLE)("sign-up with verification skipped", () => {
  test("never joins a domain-allowlisted team, but gets a personal workspace", async () => {
    const res = await api("/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Newcomer", email: `newcomer@${DOMAIN}`, password: "Newcomer1!" }),
    });
    expect(res.status).toBe(201);

    const user = (
      await pool.query<{ id: string; team_id: string | null }>(`SELECT id, team_id FROM users WHERE email = $1`, [
        `newcomer@${DOMAIN}`,
      ])
    ).rows[0]!;
    const memberships = await pool.query<{ team_id: string }>(`SELECT team_id FROM memberships WHERE user_id = $1`, [
      user.id,
    ]);
    expect(memberships.rows.map((row) => row.team_id)).not.toContain(teamId);
    expect(memberships.rows).toHaveLength(1);
    expect(user.team_id).toBe(memberships.rows[0]!.team_id);
  });
});
