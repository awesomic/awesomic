import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/354-drive-storage-usage.sql").text();
const down = await Bun.file("src/db/migrations/354-drive-storage-usage.down.sql").text();
if (!process.env.DATABASE_URL && process.env.REQUIRE_DB === "1") {
  throw new Error("REQUIRE_DB=1 requires DATABASE_URL for the migration fixture");
}
const DB_REACHABLE = await isDbReachable();

const STATE_COLUMNS = [
  "drive_storage_billed_through",
  "drive_used_bytes",
  "drive_used_sampled_at",
  "legacy_drive_copied_at",
];

async function seedSpender(client: PgClient) {
  const teamId = randomUUID();
  const userId = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'drive storage migration', $2)`, [
    teamId,
    `drive-storage-migration-${teamId}`,
  ]);
  await client.query(`INSERT INTO users (id, email, password_hash, team_id) VALUES ($1, $2, 'x', $3)`, [
    userId,
    `drive-storage-migration-${userId}@test.local`,
    teamId,
  ]);
  return { teamId, userId };
}

/** Runs a statement and returns its SQLSTATE, or null if it was accepted. */
async function refusalCode(client: PgClient, sql: string, params: unknown[] = []): Promise<string | null> {
  await client.query("SAVEPOINT attempt");
  try {
    await client.query(sql, params);
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? "unknown";
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT attempt");
  }
}

async function stateColumns(client: PgClient): Promise<string[]> {
  const res = await client.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'project_drive_state' AND column_name = ANY($1::text[])
      ORDER BY column_name`,
    [STATE_COLUMNS],
  );
  return res.rows.map((r) => r.column_name);
}

/** A connector_usage row (346) on a fresh chat session of the spender; null when accepted. */
async function connectorRefusal(client: PgClient, s: { teamId: string; userId: string }): Promise<string | null> {
  const taskId = randomUUID();
  const sessionId = randomUUID();
  await client.query(`INSERT INTO tasks (id, team_id, created_by, title) VALUES ($1, $2, $3, 'drive storage')`, [
    taskId,
    s.teamId,
    s.userId,
  ]);
  await client.query(`INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'claude', '/tmp')`, [
    sessionId,
    taskId,
  ]);
  return refusalCode(
    client,
    `INSERT INTO usage_records (session_id, user_id, team_id, type, model, cost_usd, idempotency_key)
     VALUES ($1, $2, $3, 'connector_usage', 'composio:call', 0.0005, $4)`,
    [sessionId, s.userId, s.teamId, `connector_usage:${randomUUID()}`],
  );
}

/**
 * 352's chat-less connector_usage row: a deleted chat's app call billed by its
 * occurrence key alone. Returns [keyed, keyless] refusal codes.
 */
async function chatlessConnectorRefusals(
  client: PgClient,
  s: { teamId: string; userId: string },
): Promise<[string | null, string | null]> {
  const insert = `INSERT INTO usage_records (user_id, team_id, type, model, cost_usd, idempotency_key)
    VALUES ($1, $2, 'connector_usage', 'composio:call', 0.0005, $3)`;
  return [
    await refusalCode(client, insert, [s.userId, s.teamId, `connector_usage:${randomUUID()}`]),
    await refusalCode(client, insert, [s.userId, s.teamId, null]),
  ];
}

const insertStorage = `INSERT INTO usage_records (user_id, team_id, type, model, cost_usd, idempotency_key)
  VALUES ($1, $2, 'drive_storage', 'vercel-drive-storage', 0.01, $3)`;

describe.skipIf(!DB_REACHABLE)("354 drive storage usage (db)", () => {
  test("a drive_storage row stands alone with its key, once per key, and only with a key", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const s = await seedSpender(client);
      const key = `drive_storage:${randomUUID()}:2026-10-14`;
      expect(await refusalCode(client, insertStorage, [s.userId, s.teamId, key])).toBeNull();
      await client.query(insertStorage, [s.userId, s.teamId, key]);
      // The partial unique index refuses the same day twice.
      expect(await refusalCode(client, insertStorage, [s.userId, s.teamId, key])).toBe("23505");
      // Without a key there is nothing to dedupe it by, and no run or session to attach it to.
      expect(await refusalCode(client, insertStorage, [s.userId, s.teamId, null])).toBe("23514");
      // Other unattached kinds are still refused.
      expect(
        await refusalCode(
          client,
          `INSERT INTO usage_records (user_id, team_id, type, model, cost_usd, idempotency_key)
           VALUES ($1, $2, 'token', 'm', 1, $3)`,
          [s.userId, s.teamId, `k-${randomUUID()}`],
        ),
      ).toBe("23514");
      expect(await stateColumns(client)).toEqual(STATE_COLUMNS);
      // Main's connector_usage kind (346) is still accepted, and 352's chat-less
      // keyed connector_usage row still stands alone while a keyless one is refused.
      expect(await connectorRefusal(client, s)).toBeNull();
      expect(await chatlessConnectorRefusals(client, s)).toEqual([null, "23514"]);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });

  test("rollback refuses while storage billing history exists, and round-trips when none does", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    try {
      // Everything here, schema changes included, is rolled back at the end.
      await client.query("BEGIN");
      await client.query("SAVEPOINT clean_round_trip");
      // Other tests in this database leave storage rows behind; the clean case needs none.
      await client.query(`DELETE FROM usage_records WHERE type = 'drive_storage'`);
      await client.query(down);
      expect(await stateColumns(client)).toEqual([]);
      const index = await client.query(
        `SELECT 1 FROM pg_indexes WHERE indexname = 'idx_usage_records_drive_storage_idempotency'`,
      );
      expect(index.rows).toHaveLength(0);
      const s = await seedSpender(client);
      expect(await refusalCode(client, insertStorage, [s.userId, s.teamId, `k-${randomUUID()}`])).toBe("23514");
      // The rollback restores main's kinds, connector_usage included.
      expect(await connectorRefusal(client, s)).toBeNull();
      // ...and 352's attachment rule: a keyed chat-less connector_usage row stands alone.
      expect(await chatlessConnectorRefusals(client, s)).toEqual([null, "23514"]);
      await client.query(up);
      expect(await connectorRefusal(client, s)).toBeNull();
      expect(await chatlessConnectorRefusals(client, s)).toEqual([null, "23514"]);
      expect(await stateColumns(client)).toEqual(STATE_COLUMNS);
      await client.query("ROLLBACK TO SAVEPOINT clean_round_trip");

      const billed = await seedSpender(client);
      await client.query(insertStorage, [billed.userId, billed.teamId, `drive_storage:${randomUUID()}:2026-10-14`]);
      await expect(client.query(down)).rejects.toThrow(/drive_storage usage rows are billing history/);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});
