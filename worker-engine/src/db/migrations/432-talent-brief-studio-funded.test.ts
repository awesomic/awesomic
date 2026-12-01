import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgClient } from "../../__tests__/setup.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const dir = "src/db/migrations";
const UP = await Bun.file(`${dir}/432-talent-brief-studio-funded.sql`).text();
const DOWN = await Bun.file(`${dir}/432-talent-brief-studio-funded.down.sql`).text();
const DB_REACHABLE = await isDbReachable();

/** Runs `body` in a transaction that is always rolled back, so the shared schema is untouched. */
async function inRollback(body: (client: PgClient) => Promise<void>): Promise<void> {
  const pool = await getTestPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await body(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}

async function columns(client: PgClient): Promise<string[]> {
  const result = await client.query<{ name: string }>(
    `SELECT table_name || '.' || column_name || ' ' || data_type || ' default ' || column_default AS name
       FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND column_name IN ('briefing_messages_admitted', 'studio_absorbed')
      ORDER BY 1`,
  );
  return result.rows.map((row) => row.name);
}

/** A task with one Talent briefing session and one ordinary session. */
async function seedSessions(client: PgClient): Promise<{ userId: string; brief: string; agent: string }> {
  const teamId = randomUUID();
  const userId = randomUUID();
  await client.query("INSERT INTO teams (id, name, slug) VALUES ($1, 'm432', $2)", [teamId, `m432-${teamId}`]);
  await client.query("INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'm432', $3)", [
    userId,
    `m432-${userId}@test.local`,
    teamId,
  ]);
  const taskId = randomUUID();
  await client.query(
    "INSERT INTO tasks (id, title, team_id, created_by, source) VALUES ($1, 'm432', $2, $3, 'human')",
    [taskId, teamId, userId],
  );
  const brief = randomUUID();
  const agent = randomUUID();
  await client.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, purpose)
     VALUES ($1, $3, 'claude', '/tmp', 'archived', 'human_briefing'),
            ($2, $3, 'claude', '/tmp', 'idle', 'task_execution')`,
    [brief, agent, taskId],
  );
  return { userId, brief, agent };
}

describe.skipIf(!DB_REACHABLE)("432 Talent brief studio funding (db)", () => {
  test("adds both columns with rewrite-free constant defaults, and the rollback removes them", async () => {
    await inRollback(async (client) => {
      const applied = await columns(client);
      expect(applied).toEqual([
        "marketplace_human_briefs.briefing_messages_admitted integer default 0",
        "usage_records.studio_absorbed boolean default false",
      ]);
      await client.query(DOWN);
      expect(await columns(client)).toEqual([]);
      const trigger = await client.query(
        "SELECT 1 FROM pg_trigger WHERE tgname = 'trg_usage_records_mark_studio_absorbed'",
      );
      expect(trigger.rows).toEqual([]);
      await client.query(UP);
      expect(await columns(client)).toEqual(applied);
    });
  });

  test("marks every usage row of a Talent briefing session, whoever writes it, and nothing else", async () => {
    await inRollback(async (client) => {
      const { userId, brief, agent } = await seedSessions(client);
      // What a writer names is overruled by the session that produced the row.
      await client.query(
        `INSERT INTO usage_records (session_id, user_id, type, model, cost_usd, studio_absorbed)
         VALUES ($1, $3, 'token', 'claude-sonnet', 1.25, FALSE),
                ($2, $3, 'token', 'claude-sonnet', 1.25, TRUE)`,
        [brief, agent, userId],
      );
      const rows = await client.query<{ session_id: string; studio_absorbed: boolean; billable: string }>(
        `SELECT session_id::text, studio_absorbed, studio_billable_cost_usd::text AS billable
           FROM usage_records WHERE user_id = $1 ORDER BY studio_absorbed DESC`,
        [userId],
      );
      // The provider cost is recorded in full either way; only the allowance readers skip it.
      expect(rows.rows).toEqual([
        { session_id: brief, studio_absorbed: true, billable: "1.250000" },
        { session_id: agent, studio_absorbed: false, billable: "1.250000" },
      ]);
    });
  });

  test("the brief message counter never goes negative", async () => {
    await inRollback(async (client) => {
      const check = await client.query<{ def: string }>(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
          WHERE conname = 'marketplace_human_briefs_briefing_messages_admitted_check'`,
      );
      expect(check.rows[0]?.def).toBe("CHECK ((briefing_messages_admitted >= 0))");
    });
  });
});
