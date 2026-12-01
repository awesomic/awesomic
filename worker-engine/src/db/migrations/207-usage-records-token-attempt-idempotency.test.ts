import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, withTx } from "../../__tests__/setup.ts";
import type { PgPool } from "../../db/pool.ts";
import { createUsageStore } from "../../monitoring/usage-store.ts";

const MIGRATION_SQL = await Bun.file("src/db/migrations/207-usage-records-token-attempt-idempotency.sql").text();
const MIGRATION_DOWN_SQL = await Bun.file(
  "src/db/migrations/207-usage-records-token-attempt-idempotency.down.sql",
).text();
const DB_AVAILABLE = await isDbReachable();
const describeMigration = DB_AVAILABLE ? describe : describe.skip;

async function seedSession(client: PgClient): Promise<string> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'um205', $2)`, [teamId, `um205-${teamId}`]);
  await client.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'um205', $3)`, [
    userId,
    `um205-${userId}@test.local`,
    teamId,
  ]);
  await client.query(`INSERT INTO tasks (id, team_id, created_by, title) VALUES ($1, $2, $3, 'um205')`, [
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

describe("207-usage-records-token-attempt-idempotency SQL", () => {
  test("uniquely scopes token rows carrying the durable message-attempt-occurrence identity", () => {
    expect(MIGRATION_SQL).toContain("DROP INDEX IF EXISTS idx_usage_records_token_message_attempt");
    expect(MIGRATION_SQL).toContain("CREATE UNIQUE INDEX idx_usage_records_token_message_attempt");
    expect(MIGRATION_SQL).toContain("raw_usage_json->>'message_id'");
    expect(MIGRATION_SQL).toContain("raw_usage_json->>'attempt_index'");
    expect(MIGRATION_SQL).toContain("raw_usage_json->>'occurrence_key'");
    expect(MIGRATION_SQL).toContain("type = 'token'");
    expect(MIGRATION_DOWN_SQL.trim()).toBe("DROP INDEX IF EXISTS idx_usage_records_token_message_attempt;");
  });
});

describeMigration("207-usage-records-token-attempt-idempotency behaviour", () => {
  test("the production writer persists one token bill for a repeated message attempt", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query(MIGRATION_SQL);
      const sessionId = await seedSession(client);
      const messageId = randomUUID();
      const store = createUsageStore(client as unknown as PgPool);
      const params = {
        sessionId,
        type: "token" as const,
        model: "claude-opus-4-7",
        inputTokens: 100,
        outputTokens: 20,
        costUsd: 0.01,
        messageId,
        attemptIndex: 1,
        occurrenceKey: "root",
        codexUsageCumulative: { providerSessionId: "thread-1", inputTokens: 100 },
      };

      const first = await store.insertTokenAttempt(params);
      const repeated = await store.insertTokenAttempt({
        ...params,
        codexUsageCumulative: { providerSessionId: "thread-1", inputTokens: 999 },
      });

      expect(first).toBe(true);
      expect(repeated).toBe(false);
      const { rows } = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count
           FROM usage_records
          WHERE raw_usage_json->>'message_id' = $1
            AND raw_usage_json->>'attempt_index' = '1'`,
        [messageId],
      );
      expect(rows[0]?.count).toBe("1");
      const cumulative = await client.query<{ codex_usage_cumulative: Record<string, unknown> }>(
        "SELECT codex_usage_cumulative FROM agent_sessions WHERE id = $1",
        [sessionId],
      );
      expect(cumulative.rows[0]?.codex_usage_cumulative).toMatchObject({ inputTokens: 100 });
    });
  });

  test("historical token rows without attempt metadata remain repeatable", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query(MIGRATION_SQL);
      const sessionId = await seedSession(client);
      await client.query(
        `INSERT INTO usage_records (session_id, user_id, team_id, type, model, input_tokens, output_tokens, cost_usd, cost_usd_source)
         SELECT $1, t.created_by, t.team_id, 'token', 'claude-opus-4-7', 1, 1, 0.01, 'local_estimate'
           FROM agent_sessions s JOIN tasks t ON t.id = s.task_id WHERE s.id = $1`,
        [sessionId],
      );
      await client.query(
        `INSERT INTO usage_records (session_id, user_id, team_id, type, model, input_tokens, output_tokens, cost_usd, cost_usd_source)
         SELECT $1, t.created_by, t.team_id, 'token', 'claude-opus-4-7', 1, 1, 0.01, 'local_estimate'
           FROM agent_sessions s JOIN tasks t ON t.id = s.task_id WHERE s.id = $1`,
        [sessionId],
      );
      const { rows } = await client.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM usage_records WHERE session_id = $1",
        [sessionId],
      );
      expect(rows[0]?.count).toBe("2");
    });
  });

  test("different attempts remain independently billable", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query(MIGRATION_SQL);
      const sessionId = await seedSession(client);
      const messageId = randomUUID();
      const store = createUsageStore(client as unknown as PgPool);
      const base = {
        sessionId,
        type: "token" as const,
        model: "claude-opus-4-7",
        inputTokens: 100,
        outputTokens: 20,
        costUsd: 0.01,
        messageId,
        occurrenceKey: "root",
      };
      expect(await store.insertTokenAttempt({ ...base, attemptIndex: 1 })).toBe(true);
      expect(await store.insertTokenAttempt({ ...base, attemptIndex: 2 })).toBe(true);
    });
  });

  test("distinct occurrences within one delivery remain independently billable", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query(MIGRATION_SQL);
      const sessionId = await seedSession(client);
      const messageId = randomUUID();
      const store = createUsageStore(client as unknown as PgPool);
      const base = {
        sessionId,
        type: "token" as const,
        model: "claude-opus-4-7",
        inputTokens: 100,
        outputTokens: 20,
        costUsd: 0.01,
        messageId,
        attemptIndex: 1,
      };
      expect(await store.insertTokenAttempt({ ...base, occurrenceKey: "root" })).toBe(true);
      expect(await store.insertTokenAttempt({ ...base, occurrenceKey: "fusion:child-1" })).toBe(true);
      expect(await store.insertTokenAttempt({ ...base, occurrenceKey: "fusion:child-1" })).toBe(false);
    });
  });

  test("down migration restores duplicate annotated inserts", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query(MIGRATION_SQL);
      await client.query(MIGRATION_DOWN_SQL);
      const sessionId = await seedSession(client);
      const messageId = randomUUID();
      const rawUsage = JSON.stringify({ message_id: messageId, attempt_index: 1, occurrence_key: "root" });
      const insert = () =>
        client.query(
          `INSERT INTO usage_records (session_id, user_id, team_id, type, model, input_tokens, output_tokens, cost_usd, cost_usd_source, raw_usage_json)
           SELECT $1, t.created_by, t.team_id, 'token', 'claude-opus-4-7', 1, 1, 0.01, 'local_estimate', $2::jsonb
             FROM agent_sessions s JOIN tasks t ON t.id = s.task_id WHERE s.id = $1`,
          [sessionId, rawUsage],
        );
      await insert();
      await insert();
      const { rows } = await client.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM usage_records WHERE session_id = $1",
        [sessionId],
      );
      expect(rows[0]?.count).toBe("2");
    });
  });
});
