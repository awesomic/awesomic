import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, withTx } from "../../__tests__/setup.ts";

const MIGRATION_SQL = await Bun.file("src/db/migrations/346-usage-connector-usage.sql").text();
const MIGRATION_DOWN_SQL = await Bun.file("src/db/migrations/346-usage-connector-usage.down.sql").text();
const DB_AVAILABLE = await isDbReachable();
const describeMigration = DB_AVAILABLE ? describe : describe.skip;

const INDEX_NAME = "idx_usage_records_connector_idempotency";
const EXISTING_TYPES = ["token", "image_gen", "video_gen", "sandbox_compute", "audio_transcription"];

async function seedSession(client: PgClient): Promise<string> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'um346', $2)`, [teamId, `um346-${teamId}`]);
  await client.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'um346', $3)`, [
    userId,
    `um346-${userId}@test.local`,
    teamId,
  ]);
  await client.query(`INSERT INTO tasks (id, team_id, created_by, title) VALUES ($1, $2, $3, 'um346')`, [
    taskId,
    teamId,
    userId,
  ]);
  await client.query(`INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'claude', '/tmp')`, [
    sessionId,
    taskId,
  ]);
  return sessionId;
}

async function insertUsage(client: PgClient, sessionId: string, type: string, idempotencyKey: string): Promise<void> {
  await client.query(
    `INSERT INTO usage_records (session_id, user_id, team_id, type, model,
                                input_tokens, output_tokens, cost_usd, cost_usd_source, idempotency_key)
     SELECT $1, t.created_by, t.team_id, $2, 'composio:call:gmail:GMAIL_FETCH_EMAILS', 0, 0, 0.0005, 'provider', $3
       FROM agent_sessions s JOIN tasks t ON t.id = s.task_id
      WHERE s.id = $1`,
    [sessionId, type, idempotencyKey],
  );
}

async function errorCode(run: () => Promise<void>): Promise<string | undefined> {
  try {
    await run();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe("346-usage-connector-usage SQL", () => {
  test("adds connector_usage and keeps every existing usage kind", () => {
    const check = MIGRATION_SQL.slice(MIGRATION_SQL.indexOf("ADD CONSTRAINT usage_records_type_check"));
    for (const type of [...EXISTING_TYPES, "connector_usage"]) expect(check).toContain(`'${type}'`);
  });

  test("gives connector usage its own idempotency index and leaves the media index alone", () => {
    expect(MIGRATION_SQL).toContain(`CREATE UNIQUE INDEX ${INDEX_NAME}`);
    expect(MIGRATION_SQL).toContain("ON usage_records (idempotency_key)");
    expect(MIGRATION_SQL).toContain("WHERE type = 'connector_usage'");
    expect(MIGRATION_SQL).not.toMatch(/DROP INDEX[^;]*generation_idempotency/);
  });

  test("rollback never deletes billed connector rows: it refuses first, then restores the old kind check", () => {
    expect(MIGRATION_DOWN_SQL).not.toMatch(/DELETE\s+FROM\s+usage_records/i);
    const refuse = MIGRATION_DOWN_SQL.indexOf("RAISE EXCEPTION");
    const dropIndex = MIGRATION_DOWN_SQL.indexOf(`DROP INDEX IF EXISTS ${INDEX_NAME}`);
    const restoreCheck = MIGRATION_DOWN_SQL.indexOf("ADD CONSTRAINT usage_records_type_check");
    expect(refuse).toBeGreaterThanOrEqual(0);
    expect(dropIndex).toBeGreaterThan(refuse);
    expect(restoreCheck).toBeGreaterThan(dropIndex);
    const restored = MIGRATION_DOWN_SQL.slice(restoreCheck);
    for (const type of EXISTING_TYPES) expect(restored).toContain(`'${type}'`);
    expect(restored).not.toContain("'connector_usage'");
  });
});

describeMigration("346-usage-connector-usage behaviour", () => {
  test("accepts a connector_usage row", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query(MIGRATION_SQL);
      const sessionId = await seedSession(client);
      await insertUsage(client, sessionId, "connector_usage", `connector_usage:${randomUUID()}`);
      const { rows } = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM usage_records WHERE session_id = $1 AND type = 'connector_usage'`,
        [sessionId],
      );
      expect(rows[0]?.count).toBe("1");
    });
  });

  test("rejects a second bill for the same connector occurrence", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query(MIGRATION_SQL);
      const sessionId = await seedSession(client);
      const key = `connector_usage:${randomUUID()}`;
      await insertUsage(client, sessionId, "connector_usage", key);
      expect(await errorCode(() => insertUsage(client, sessionId, "connector_usage", key))).toBe("23505");
    });
  });

  test("connector and media keys live in separate namespaces; media dedupe still holds", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query(MIGRATION_SQL);
      const sessionId = await seedSession(client);
      const shared = `shared:${randomUUID()}`;
      await insertUsage(client, sessionId, "connector_usage", shared);
      await insertUsage(client, sessionId, "image_gen", shared);
      expect(await errorCode(() => insertUsage(client, sessionId, "video_gen", shared))).toBe("23505");
    });
  });

  test("rollback refuses while billed connector rows exist and keeps them", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query(MIGRATION_SQL);
      const sessionId = await seedSession(client);
      await insertUsage(client, sessionId, "connector_usage", `connector_usage:${randomUUID()}`);
      await client.query("SAVEPOINT before_down");
      await expect(client.query(MIGRATION_DOWN_SQL)).rejects.toThrow(/connector_usage rows are billing history/);
      await client.query("ROLLBACK TO SAVEPOINT before_down");
      const { rows } = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM usage_records WHERE session_id = $1 AND type = 'connector_usage'`,
        [sessionId],
      );
      expect(rows[0]?.count).toBe("1");
    });
  });

  test("rollback with no connector rows rejects connector_usage again", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query(MIGRATION_SQL);
      // Inside this rolled-back transaction only: other suites may have committed connector rows.
      await client.query(`DELETE FROM usage_records WHERE type = 'connector_usage'`);
      const sessionId = await seedSession(client);
      await client.query(MIGRATION_DOWN_SQL);
      expect(await errorCode(() => insertUsage(client, sessionId, "connector_usage", randomUUID()))).toBe("23514");
    });
  });
});
