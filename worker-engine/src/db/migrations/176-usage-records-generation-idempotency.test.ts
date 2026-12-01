import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, withTx } from "../../__tests__/setup.ts";
import { videoJobUsageKey } from "../../queue/video-usage-recording.ts";

const MIGRATION_SQL = await Bun.file("src/db/migrations/176-usage-records-generation-idempotency.sql").text();
const MIGRATION_DOWN_SQL = await Bun.file("src/db/migrations/176-usage-records-generation-idempotency.down.sql").text();
const DB_AVAILABLE = await isDbReachable();
const describeMigration = DB_AVAILABLE ? describe : describe.skip;

const INDEX_NAME = "idx_usage_records_generation_idempotency";

async function seedSession(client: PgClient): Promise<string> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'um176', $2)`, [teamId, `um176-${teamId}`]);
  await client.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'um176', $3)`, [
    userId,
    `um176-${userId}@test.local`,
    teamId,
  ]);
  await client.query(`INSERT INTO tasks (id, team_id, created_by, title) VALUES ($1, $2, $3, 'um176')`, [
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

async function insertUsage(
  client: PgClient,
  sessionId: string,
  type: string,
  idempotencyKey: string | null,
): Promise<void> {
  await client.query(
    `INSERT INTO usage_records (session_id, user_id, team_id, type, model,
                                input_tokens, output_tokens, cost_usd, cost_usd_source, idempotency_key)
     SELECT $1, t.created_by, t.team_id, $2, 'google/veo-3.1-lite', 0, 0, 1.25, 'provider', $3
       FROM agent_sessions s JOIN tasks t ON t.id = s.task_id
      WHERE s.id = $1`,
    [sessionId, type, idempotencyKey],
  );
}

describe("176-usage-records-generation-idempotency SQL", () => {
  test("scopes the unique index to the two generation types and non-null keys", () => {
    expect(MIGRATION_SQL).toContain("CREATE UNIQUE INDEX");
    expect(MIGRATION_SQL).toContain("ON usage_records (idempotency_key)");
    expect(MIGRATION_SQL).toContain("type IN ('image_gen', 'video_gen')");
    expect(MIGRATION_SQL).toContain("idempotency_key IS NOT NULL");
  });

  test("is re-runnable and reversible", () => {
    expect(MIGRATION_SQL).toContain(`DROP INDEX IF EXISTS ${INDEX_NAME}`);
    expect(MIGRATION_DOWN_SQL.trim()).toBe(`DROP INDEX IF EXISTS ${INDEX_NAME};`);
  });
});

describeMigration("176-usage-records-generation-idempotency behaviour", () => {
  test("rejects a second bill for the same video job", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query(MIGRATION_SQL);
      const sessionId = await seedSession(client);
      const key = videoJobUsageKey(randomUUID());

      await insertUsage(client, sessionId, "video_gen", key);

      let code: string | undefined;
      try {
        await insertUsage(client, sessionId, "video_gen", key);
      } catch (error) {
        code = (error as { code?: string }).code;
      }
      expect(code).toBe("23505");
    });
  });

  test("leaves the MCP-extractor rows alone — they bill per turn with a null key", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query(MIGRATION_SQL);
      const sessionId = await seedSession(client);

      await insertUsage(client, sessionId, "video_gen", null);
      await insertUsage(client, sessionId, "video_gen", null);

      const { rows } = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM usage_records WHERE session_id = $1`,
        [sessionId],
      );
      expect(rows[0]?.count).toBe("2");
    });
  });

  test("guards the key across both generation types, not per type", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query(MIGRATION_SQL);
      const sessionId = await seedSession(client);
      const key = videoJobUsageKey(randomUUID());

      await insertUsage(client, sessionId, "video_gen", key);

      let code: string | undefined;
      try {
        await insertUsage(client, sessionId, "image_gen", key);
      } catch (error) {
        code = (error as { code?: string }).code;
      }
      expect(code).toBe("23505");
    });
  });

  test("down migration restores duplicate inserts", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query(MIGRATION_SQL);
      await client.query(MIGRATION_DOWN_SQL);
      const sessionId = await seedSession(client);
      const key = videoJobUsageKey(randomUUID());

      await insertUsage(client, sessionId, "video_gen", key);
      await insertUsage(client, sessionId, "video_gen", key);

      const { rows } = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM usage_records WHERE idempotency_key = $1`,
        [key],
      );
      expect(rows[0]?.count).toBe("2");
    });
  });
});
