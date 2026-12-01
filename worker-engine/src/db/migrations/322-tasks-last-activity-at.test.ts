import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, withTx } from "../../__tests__/setup.ts";
import { createTaskStore } from "../../api/task-db.ts";

const MIGRATION_SQL = await Bun.file("src/db/migrations/322-tasks-last-activity-at.sql").text();
const MIGRATION_DOWN_SQL = await Bun.file("src/db/migrations/322-tasks-last-activity-at.down.sql").text();
const DB_AVAILABLE = await isDbReachable();
const describeDb = DB_AVAILABLE ? describe : describe.skip;

/**
 * The read-time expression `/tasks` sorted by before this migration, verbatim.
 * The stored column must equal it; this is the parity oracle.
 */
const DERIVED_BEFORE_322_SQL = `
  SELECT t.id, date_trunc('milliseconds', GREATEST(
           t.updated_at,
           COALESCE(lm.created_at, t.updated_at),
           COALESCE(ra.last_run_activity_at, t.updated_at),
           COALESCE(aa.last_agent_activity_at, t.updated_at)
         )) AS derived, t.last_activity_at AS stored
    FROM tasks t
    LEFT JOIN LATERAL (
      SELECT created_at FROM task_messages WHERE task_id = t.id ORDER BY created_at DESC LIMIT 1
    ) lm ON true
    LEFT JOIN LATERAL (
      SELECT MAX(GREATEST(
        COALESCE(r.updated_at, t.updated_at),
        COALESCE(r.ended_at, t.updated_at),
        COALESCE(r.started_at, t.updated_at)
      )) AS last_run_activity_at
      FROM runs r WHERE r.task_id = t.id
    ) ra ON true
    LEFT JOIN LATERAL (
      SELECT MAX(GREATEST(
        COALESCE(s.updated_at, t.updated_at),
        COALESCE(s.last_message_at, t.updated_at),
        COALESCE(am.created_at, t.updated_at)
      )) AS last_agent_activity_at
      FROM agent_sessions s
      LEFT JOIN LATERAL (
        SELECT created_at FROM agent_messages WHERE session_id = s.id ORDER BY created_at DESC LIMIT 1
      ) am ON true
      WHERE s.task_id = t.id AND s.status != 'archived'
    ) aa ON true
   WHERE t.id = ANY($1::uuid[])`;

interface Fixture {
  teamId: string;
  userId: string;
}

async function seedOwner(client: PgClient): Promise<Fixture> {
  const teamId = randomUUID();
  const userId = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'm322', $2)`, [teamId, `m322-${teamId}`]);
  await client.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'm322', $3)`, [
    userId,
    `m322-${userId}@test.local`,
    teamId,
  ]);
  return { teamId, userId };
}

async function insertTask(client: PgClient, owner: Fixture, updatedAt: string, source = "agent"): Promise<string> {
  const id = randomUUID();
  await client.query(
    `INSERT INTO tasks (id, team_id, created_by, title, status, updated_at, source)
     VALUES ($1, $2, $3, 'm322', 'running', $4::timestamptz, $5)`,
    [id, owner.teamId, owner.userId, updatedAt, source],
  );
  return id;
}

async function insertSession(
  client: PgClient,
  taskId: string,
  at: string,
  status = "idle",
  lastMessageAt: string | null = null,
): Promise<string> {
  const id = randomUUID();
  await client.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, created_at, updated_at, last_message_at)
     VALUES ($1, $2, 'claude', '/tmp', $3, $4::timestamptz, $4::timestamptz, $5::timestamptz)`,
    [id, taskId, status, at, lastMessageAt],
  );
  return id;
}

async function insertAgentMessage(client: PgClient, sessionId: string, seq: number, at: string): Promise<void> {
  await client.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, $3, 'assistant', 'message', '{"text":"hi"}'::jsonb, $4::timestamptz)`,
    [randomUUID(), sessionId, seq, at],
  );
}

async function stored(client: PgClient, taskId: string): Promise<{ last: Date | null; updated: Date }> {
  const result = await client.query<{ last_activity_at: Date | null; updated_at: Date }>(
    `SELECT last_activity_at, updated_at FROM tasks WHERE id = $1`,
    [taskId],
  );
  return { last: result.rows[0]!.last_activity_at, updated: result.rows[0]!.updated_at };
}

async function txNow(client: PgClient): Promise<Date> {
  return (await client.query<{ now: Date }>(`SELECT date_trunc('milliseconds', now()) AS now`)).rows[0]!.now;
}

describe("322-tasks-last-activity-at SQL", () => {
  test("never watches the streaming transcript table", () => {
    expect(MIGRATION_SQL).not.toMatch(/ON agent_messages/i);
  });
});

describeDb("322-tasks-last-activity-at triggers", () => {
  test("is idempotent and stores millisecond precision", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query(MIGRATION_SQL);
      await client.query(MIGRATION_SQL);
      const column = await client.query<{ datetime_precision: number }>(
        `SELECT datetime_precision FROM information_schema.columns
          WHERE table_name = 'tasks' AND column_name = 'last_activity_at'`,
      );
      expect(column.rows[0]?.datetime_precision).toBe(3);
      const owner = await seedOwner(client);
      const taskId = await insertTask(client, owner, "2026-01-01T00:00:00.123456Z");
      expect((await stored(client, taskId)).last?.toISOString()).toBe("2026-01-01T00:00:00.123Z");
    });
  });

  test("a session write moves the chat forward without counting as a chat-row change", async () => {
    await withTx(await getTestPool(), async (client) => {
      const owner = await seedOwner(client);
      const taskId = await insertTask(client, owner, "2026-01-01T00:00:00Z");
      const sessionId = await insertSession(client, taskId, "2026-01-02T00:00:00Z");
      expect((await stored(client, taskId)).last?.toISOString()).toBe("2026-01-02T00:00:00.000Z");

      await client.query(`UPDATE agent_sessions SET status = 'running', updated_at = now() WHERE id = $1`, [sessionId]);
      const after = await stored(client, taskId);
      expect(after.last?.getTime()).toBe((await txNow(client)).getTime());
      expect(after.updated.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    });
  });

  test("renaming the chat keeps bumping updated_at and activity", async () => {
    await withTx(await getTestPool(), async (client) => {
      const owner = await seedOwner(client);
      const taskId = await insertTask(client, owner, "2026-01-01T00:00:00Z");
      await client.query(`UPDATE tasks SET title = 'renamed' WHERE id = $1`, [taskId]);
      const now = await txNow(client);
      const after = await stored(client, taskId);
      expect(after.updated.getTime()).toBeGreaterThanOrEqual(now.getTime());
      expect(after.last?.getTime()).toBe(now.getTime());
    });
  });

  test("legacy task messages and runs count as activity", async () => {
    await withTx(await getTestPool(), async (client) => {
      const owner = await seedOwner(client);
      const taskId = await insertTask(client, owner, "2026-01-01T00:00:00Z");
      await client.query(
        `INSERT INTO task_messages (task_id, role, content, created_at) VALUES ($1, 'user', 'x', '2026-01-03T00:00:00Z')`,
        [taskId],
      );
      expect((await stored(client, taskId)).last?.toISOString()).toBe("2026-01-03T00:00:00.000Z");

      await client.query(
        `INSERT INTO runs (task_id, role, idempotency_key, started_at, updated_at)
         VALUES ($1, 'designer', $2, '2026-01-04T00:00:00Z', '2026-01-04T00:00:00Z')`,
        [taskId, randomUUID()],
      );
      expect((await stored(client, taskId)).last?.toISOString()).toBe("2026-01-04T00:00:00.000Z");
    });
  });

  test("archiving the session or deleting a message re-derives, even backwards", async () => {
    await withTx(await getTestPool(), async (client) => {
      const owner = await seedOwner(client);
      const taskId = await insertTask(client, owner, "2026-01-01T00:00:00Z");
      await client.query(
        `INSERT INTO task_messages (id, task_id, role, content, created_at)
         VALUES ($1, $2, 'user', 'x', '2026-01-02T00:00:00Z')`,
        [randomUUID(), taskId],
      );
      const sessionId = await insertSession(client, taskId, "2026-01-05T00:00:00Z");
      expect((await stored(client, taskId)).last?.toISOString()).toBe("2026-01-05T00:00:00.000Z");

      await client.query(`UPDATE agent_sessions SET status = 'archived' WHERE id = $1`, [sessionId]);
      expect((await stored(client, taskId)).last?.toISOString()).toBe("2026-01-02T00:00:00.000Z");

      await client.query(`DELETE FROM task_messages WHERE task_id = $1`, [taskId]);
      expect((await stored(client, taskId)).last?.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    });
  });

  test("the migration fills chats that existed before it, then forbids NULL", async () => {
    await withTx(await getTestPool(), async (client) => {
      // Recreate the pre-migration shape: an existing chat with no stored value.
      await client.query(`ALTER TABLE tasks ALTER COLUMN last_activity_at DROP NOT NULL`);
      const owner = await seedOwner(client);
      const taskId = await insertTask(client, owner, "2026-01-01T00:00:00Z");
      await client.query(`UPDATE tasks SET last_activity_at = NULL WHERE id = $1`, [taskId]);
      const sessionId = await insertSession(client, taskId, "2026-01-02T00:00:00Z");
      await insertAgentMessage(client, sessionId, 1, "2026-01-03T00:00:00Z");
      expect((await stored(client, taskId)).last).toBeNull();

      await client.query(MIGRATION_SQL);
      expect((await stored(client, taskId)).last?.toISOString()).toBe("2026-01-03T00:00:00.000Z");
      expect((await stored(client, taskId)).updated.toISOString()).toBe("2026-01-01T00:00:00.000Z");
      await expect(client.query(`UPDATE tasks SET last_activity_at = NULL WHERE id = $1`, [taskId])).rejects.toThrow(
        /null value/,
      );
    });
  });

  test("parity: the stored column equals the pre-322 read-time expression", async () => {
    await withTx(await getTestPool(), async (client) => {
      const owner = await seedOwner(client);
      const ids: string[] = [];

      // Plain agent chat whose turn streamed and then settled.
      const streamed = await insertTask(client, owner, "2026-02-01T00:00:00Z");
      const streamedSession = await insertSession(client, streamed, "2026-02-01T00:01:00Z", "running");
      await insertAgentMessage(client, streamedSession, 1, "2026-02-01T00:02:00Z");
      await client.query(
        `UPDATE agent_sessions SET last_message_at = '2026-02-01T00:02:00Z', status = 'idle' WHERE id = $1`,
        [streamedSession],
      );
      ids.push(streamed);

      // Archived old session plus a fresh replacement.
      const replaced = await insertTask(client, owner, "2026-02-02T00:00:00Z");
      const old = await insertSession(client, replaced, "2026-02-02T00:05:00Z");
      await client.query(`UPDATE agent_sessions SET status = 'archived' WHERE id = $1`, [old]);
      await insertSession(client, replaced, "2026-02-02T00:03:00Z");
      ids.push(replaced);

      // Only an archived session: activity falls back to the chat row.
      const onlyArchived = await insertTask(client, owner, "2026-02-03T00:00:00Z");
      const gone = await insertSession(client, onlyArchived, "2026-02-03T00:09:00Z");
      await client.query(`UPDATE agent_sessions SET status = 'archived' WHERE id = $1`, [gone]);
      ids.push(onlyArchived);

      // Marketplace (talent) chat: the sync rewrites the chat row.
      const marketplace = await insertTask(client, owner, "2026-02-04T00:00:00Z", "human");
      await insertSession(client, marketplace, "2026-02-04T00:01:00Z");
      await client.query(`UPDATE tasks SET title = 'talent', status = 'review', updated_at = NOW() WHERE id = $1`, [
        marketplace,
      ]);
      ids.push(marketplace);

      // Reset to an earlier message: last_message_at moves backwards.
      const reset = await insertTask(client, owner, "2026-02-05T00:00:00Z");
      const resetSession = await insertSession(client, reset, "2026-02-05T00:00:00Z");
      await insertAgentMessage(client, resetSession, 1, "2026-02-05T00:01:00Z");
      await insertAgentMessage(client, resetSession, 2, "2026-02-05T00:02:00Z");
      await client.query(`DELETE FROM agent_messages WHERE session_id = $1 AND seq > 1`, [resetSession]);
      await client.query(
        `UPDATE agent_sessions
            SET status = 'idle',
                last_message_at = (SELECT created_at FROM agent_messages WHERE session_id = $1 ORDER BY seq DESC LIMIT 1)
          WHERE id = $1`,
        [resetSession],
      );
      ids.push(reset);

      // Legacy pipeline chat with brief messages and a finished run.
      const legacy = await insertTask(client, owner, "2026-02-06T00:00:00Z");
      await client.query(
        `INSERT INTO task_messages (task_id, role, content, created_at) VALUES ($1, 'user', 'x', '2026-02-06T00:01:00Z')`,
        [legacy],
      );
      await client.query(
        `INSERT INTO runs (task_id, role, idempotency_key, started_at, ended_at, updated_at)
         VALUES ($1, 'designer', $2, '2026-02-06T00:02:00Z', '2026-02-06T00:07:00Z', '2026-02-06T00:03:00Z')`,
        [legacy, randomUUID()],
      );
      ids.push(legacy);

      // Untouched chat.
      ids.push(await insertTask(client, owner, "2026-02-07T00:00:00.999999Z"));

      const rows = (await client.query<{ id: string; derived: Date; stored: Date }>(DERIVED_BEFORE_322_SQL, [ids]))
        .rows;
      expect(rows).toHaveLength(ids.length);
      for (const row of rows) {
        expect({ id: row.id, stored: row.stored?.toISOString() }).toEqual({
          id: row.id,
          stored: row.derived.toISOString(),
        });
      }
    });
  });
});

describeDb("322-tasks-last-activity-at indexes serve the Recents read", () => {
  test("each access branch of the default list is an index range read", async () => {
    await withTx(await getTestPool(), async (client) => {
      const teamId = randomUUID();
      const userId = randomUUID();
      let captured: { sql: string; params: unknown[] } | null = null;
      await createTaskStore({
        query: async (sql: string, params: unknown[]) => {
          captured = { sql, params };
          return { rows: [] };
        },
      } as never).list({
        teamId,
        orCreatedBy: userId,
        viewer: { userId, userRole: "user", teamId, teamRole: "member" },
        limit: 26,
      });
      const query = captured as unknown as { sql: string; params: unknown[] };
      // Deterministic on an empty database: a partial index whose predicate
      // the query no longer implies is still refused (database-performance.md).
      await client.query("SET LOCAL enable_seqscan = off");
      const plan = (await client.query<{ "QUERY PLAN": string }>(`EXPLAIN ${query.sql}`, query.params)).rows
        .map((row) => row["QUERY PLAN"])
        .join("\n");
      expect(plan).toContain("tasks_team_last_activity_idx");
      expect(plan).toContain("tasks_creator_last_activity_idx");
    });
  });
});

describeDb("322-tasks-last-activity-at rollback", () => {
  test("the down script removes every 322 object and restores the plain updated_at trigger, and 322 reapplies", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query(MIGRATION_DOWN_SQL);
      const left = await client.query<{ objects: string }>(
        `SELECT
           (SELECT count(*) FROM information_schema.columns
             WHERE table_name = 'tasks' AND column_name = 'last_activity_at')
         + (SELECT count(*) FROM pg_proc WHERE proname LIKE '%task_last_activity%' OR proname IN ('tasks_touch_updated_and_activity', 'task_derived_last_activity_at'))
         + (SELECT count(*) FROM pg_indexes WHERE indexname LIKE 'tasks_%last_activity_idx')
         + (SELECT count(*) FROM pg_trigger WHERE tgname LIKE '%task_last_activity%') AS objects`,
      );
      expect(Number(left.rows[0]?.objects)).toBe(0);
      const trigger = await client.query<{ def: string }>(
        `SELECT pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgname = 'trg_tasks_updated_at'`,
      );
      expect(trigger.rows[0]?.def).toContain(
        "BEFORE UPDATE ON public.tasks FOR EACH ROW EXECUTE FUNCTION update_updated_at()",
      );

      const owner = await seedOwner(client);
      const taskId = await insertTask(client, owner, "2026-01-01T00:00:00Z");
      await client.query(MIGRATION_SQL);
      expect((await stored(client, taskId)).last?.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    });
  });
});
