import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import type { PgPool } from "@/db/pool.ts";
import { _resetTeamSecretKeyCacheForTests } from "@/secrets/team-secrets.ts";
import { awesomicCloudStubFetch, STUB_TEAM_ID, STUB_USER_TOKEN } from "@/shared/__tests__/awesomic-cloud-stub.ts";
import { AWESOMIC_INSTANCE_HEADER } from "@/shared/awesomic-cloud-wire.ts";
import { readAwesomicConnection, readAwesomicRefreshToken, saveAwesomicConnected } from "../connection-store.ts";
import { countAwesomicUsage, runAwesomicHeartbeat, startAwesomicCloudTimer } from "../heartbeat.ts";
import { forgetAwesomicAccess } from "../session.ts";

const DB_AVAILABLE = await isDbReachable();
const AWESOMIC = "https://awesomic.example.test";

function fakeAwesomic(token: () => Response | Promise<Response>) {
  const seen: Request[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    seen.push(request.clone());
    if (new URL(request.url).pathname === "/api/connect/oauth/token") return token();
    return awesomicCloudStubFetch(request);
  }) as typeof fetch;
  return { seen, fetchImpl };
}

const rotated = () =>
  Response.json({
    access_token: STUB_USER_TOKEN,
    refresh_token: "cr_rotated",
    expires_in: 3600,
    scope: "instance content:read",
  });

test("no Awesomic URL (Awesomic itself) starts no timer", () => {
  expect(startAwesomicCloudTimer({ pool: {} as PgPool, awesomicUrl: null })).toBeNull();
});

describe.skipIf(!DB_AVAILABLE)("daily heartbeat", () => {
  let pool: PgPool;
  let userId: string;
  const previousKey = process.env.SOMIC_SECRET_ENC_KEY;

  beforeEach(async () => {
    process.env.SOMIC_SECRET_ENC_KEY = "3".repeat(64);
    _resetTeamSecretKeyCacheForTests();
    forgetAwesomicAccess();
    pool = await getTestPool();
    await pool.query("DELETE FROM awesomic_connection");
    userId = randomUUID();
    await pool.query("INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, 'Olena', 'x')", [
      userId,
      `hb-${userId}@example.test`,
    ]);
  });

  afterAll(async () => {
    await pool?.query("DELETE FROM awesomic_connection");
    process.env.SOMIC_SECRET_ENC_KEY = previousKey;
    _resetTeamSecretKeyCacheForTests();
  });

  async function connect() {
    await readAwesomicConnection(pool);
    await saveAwesomicConnected(pool, {
      teamId: STUB_TEAM_ID,
      oauthClientId: "dcr_1",
      refreshToken: "cr_first",
      userId,
    });
  }

  test("a Studio that never connected sends nothing", async () => {
    const { seen, fetchImpl } = fakeAwesomic(rotated);
    expect(await runAwesomicHeartbeat({ pool, awesomicUrl: AWESOMIC, fetchImpl })).toBe("not_connected");
    expect(seen).toHaveLength(0);
  });

  test("a connected Studio sends the version and counts only, with the instance header", async () => {
    await connect();
    const { instanceId } = await readAwesomicConnection(pool);
    const { seen, fetchImpl } = fakeAwesomic(rotated);
    expect(await runAwesomicHeartbeat({ pool, awesomicUrl: AWESOMIC, fetchImpl })).toBe("sent");
    const beat = seen.find((request) => new URL(request.url).pathname === "/api/instances/heartbeat");
    expect(Object.keys(await beat?.json()).sort()).toEqual(["active_users", "turns_7d", "version"]);
    for (const request of seen) expect(request.headers.get(AWESOMIC_INSTANCE_HEADER)).toBe(instanceId);
    expect((await readAwesomicRefreshToken(pool))?.refreshToken).toBe("cr_rotated");
    expect((await readAwesomicConnection(pool)).lastHeartbeatAt).not.toBeNull();
  });

  test("a token revoked on Awesomic disconnects the Studio", async () => {
    await connect();
    const { fetchImpl } = fakeAwesomic(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
    expect(await runAwesomicHeartbeat({ pool, awesomicUrl: AWESOMIC, fetchImpl })).toBe("disconnected");
    expect((await readAwesomicConnection(pool)).status).toBe("disconnected");
  });

  test("Awesomic offline keeps the connection and tries again tomorrow", async () => {
    await connect();
    const { fetchImpl } = fakeAwesomic(() => Promise.reject(new TypeError("fetch failed")));
    expect(await runAwesomicHeartbeat({ pool, awesomicUrl: AWESOMIC, fetchImpl })).toBe("offline");
    expect((await readAwesomicConnection(pool)).status).toBe("connected");
  });

  test("counts people and their chat messages of the last 7 days", async () => {
    const before = await countAwesomicUsage(pool);
    const taskId = randomUUID();
    const sessionId = randomUUID();
    await pool.query("INSERT INTO tasks (id, title, created_by) VALUES ($1, 'Hb', $2)", [taskId, userId]);
    await pool.query("INSERT INTO agent_sessions (id, task_id, cwd_path) VALUES ($1, $2, '/tmp/hb')", [
      sessionId,
      taskId,
    ]);
    for (const [seq, role] of [
      [1, "user"],
      [2, "assistant"],
      [3, "user"],
    ] as const)
      await pool.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, $3, $4, 'message', '{}'::jsonb)`,
        [randomUUID(), sessionId, seq, role],
      );
    expect(await countAwesomicUsage(pool)).toEqual({
      active_users: before.active_users + 1,
      turns_7d: before.turns_7d + 2,
    });
    await pool.query("DELETE FROM tasks WHERE id = $1", [taskId]);
  });
});
