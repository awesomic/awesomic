import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, withTx } from "../../__tests__/setup.ts";

const MIGRATION_SQL = await Bun.file("src/db/migrations/318-agent-sessions-last-context-tokens.sql").text();
const MIGRATION_DOWN_SQL = await Bun.file("src/db/migrations/318-agent-sessions-last-context-tokens.down.sql").text();
const DB_AVAILABLE = await isDbReachable();
const describeMigration = DB_AVAILABLE ? describe : describe.skip;

async function seedSession(client: PgClient): Promise<string> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'm318', $2)`, [teamId, `m318-${teamId}`]);
  await client.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'm318', $3)`, [
    userId,
    `m318-${userId}@test.local`,
    teamId,
  ]);
  await client.query(`INSERT INTO tasks (id, team_id, created_by, title) VALUES ($1, $2, $3, 'm318')`, [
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

describe("318-agent-sessions-last-context-tokens SQL", () => {
  test("adds and removes the observation columns idempotently", () => {
    expect(MIGRATION_SQL).toContain("ADD COLUMN IF NOT EXISTS last_context_tokens integer");
    expect(MIGRATION_SQL).toContain("ADD COLUMN IF NOT EXISTS last_context_tokens_at timestamptz");
    expect(MIGRATION_DOWN_SQL).toContain("DROP COLUMN IF EXISTS last_context_tokens");
    expect(MIGRATION_DOWN_SQL).toContain("DROP COLUMN IF EXISTS last_context_tokens_at");
  });
});

describeMigration("318-agent-sessions-last-context-tokens behaviour", () => {
  test("existing sessions default to no observation and accept one after the migration", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query(MIGRATION_SQL);
      await client.query(MIGRATION_SQL); // idempotent re-run
      const sessionId = await seedSession(client);

      const before = await client.query<{ last_context_tokens: number | null; last_context_tokens_at: Date | null }>(
        `SELECT last_context_tokens, last_context_tokens_at FROM agent_sessions WHERE id = $1`,
        [sessionId],
      );
      expect(before.rows[0]?.last_context_tokens).toBeNull();
      expect(before.rows[0]?.last_context_tokens_at).toBeNull();

      await client.query(
        `UPDATE agent_sessions SET last_context_tokens = $1, last_context_tokens_at = now() WHERE id = $2`,
        [33_100, sessionId],
      );
      const after = await client.query<{ last_context_tokens: number | null; last_context_tokens_at: Date | null }>(
        `SELECT last_context_tokens, last_context_tokens_at FROM agent_sessions WHERE id = $1`,
        [sessionId],
      );
      expect(after.rows[0]?.last_context_tokens).toBe(33_100);
      expect(after.rows[0]?.last_context_tokens_at).not.toBeNull();
    });
  });
});
