import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const { Pool } = pg;
const SQL = await Bun.file("src/db/migrations/218-task-notification-followers.sql").text();
const DOWN_SQL = await Bun.file("src/db/migrations/218-task-notification-followers.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("migration 218 — task notification followers", () => {
  test("pins participation-only backfill, durable explicit overrides, cascades, and both author triggers", () => {
    expect(SQL).toContain("CREATE TABLE task_notification_followers");
    expect(SQL).toContain("CHECK (source IN ('participation', 'explicit'))");
    expect(SQL).toContain("CHECK (source <> 'participation' OR following = TRUE)");
    expect(SQL).toContain("ON CONFLICT (user_id, task_id) DO NOTHING");
    expect(SQL).toContain("trg_agent_messages_task_notification_follow");
    expect(SQL).toContain("trg_agent_task_comments_task_notification_follow");
    expect(SQL).toContain("ON push_deliveries(user_id, task_id, transition_key)");
    expect(SQL).not.toMatch(/created_by.*task_notification_followers/i);
    expect(DOWN_SQL).toContain("DROP TABLE IF EXISTS task_notification_followers");
  });

  test.skipIf(!DB_REACHABLE)(
    "backfills authors and preserves explicit unfollow across later participation",
    async () => {
      const admin = await getTestPool();
      const schema = `task_followers_218_${randomUUID().replaceAll("-", "")}`;
      const connectionString =
        process.env.DATABASE_URL ?? "postgresql://worker:localdev@localhost:5432/worker_engine_test";
      await admin.query(`CREATE SCHEMA ${schema}`);
      const isolated = new Pool({ connectionString, max: 1, options: `-c search_path=${schema}` });
      const [messageUser, commentUser, optedOutUser, triggerCommentUser, deletedCommentUser, taskId, sessionId] =
        Array.from({ length: 7 }, () => randomUUID());

      try {
        await isolated.query("CREATE TABLE users (id UUID PRIMARY KEY)");
        await isolated.query("CREATE TABLE tasks (id UUID PRIMARY KEY)");
        await isolated.query(
          "CREATE TABLE agent_sessions (id UUID PRIMARY KEY, task_id UUID NOT NULL REFERENCES tasks(id))",
        );
        await isolated.query(
          "CREATE TABLE agent_messages (id UUID PRIMARY KEY, session_id UUID NOT NULL REFERENCES agent_sessions(id), role TEXT NOT NULL, message_type TEXT NOT NULL, content JSONB NOT NULL)",
        );
        await isolated.query(
          "CREATE TABLE agent_task_comments (id UUID PRIMARY KEY, task_id UUID NOT NULL REFERENCES tasks(id), author_id UUID REFERENCES users(id), deleted_at TIMESTAMPTZ)",
        );
        await isolated.query(
          "CREATE TABLE push_deliveries (user_id UUID NOT NULL, task_id UUID NOT NULL, transition_key TEXT NOT NULL, endpoint_hash TEXT)",
        );
        await isolated.query(
          "CREATE UNIQUE INDEX push_deliveries_decision_unique ON push_deliveries(task_id, transition_key) WHERE endpoint_hash IS NULL",
        );
        await isolated.query("INSERT INTO users (id) SELECT unnest($1::uuid[])", [
          [messageUser, commentUser, optedOutUser, triggerCommentUser, deletedCommentUser],
        ]);
        await isolated.query("INSERT INTO tasks (id) VALUES ($1)", [taskId]);
        await isolated.query("INSERT INTO agent_sessions (id, task_id) VALUES ($1, $2)", [sessionId, taskId]);
        await isolated.query(
          "INSERT INTO agent_messages (id, session_id, role, message_type, content) VALUES ($1, $2, 'user', 'message', $3)",
          [randomUUID(), sessionId, { text: "hello", author: { id: messageUser } }],
        );
        await isolated.query("INSERT INTO agent_task_comments (id, task_id, author_id) VALUES ($1, $2, $3)", [
          randomUUID(),
          taskId,
          commentUser,
        ]);

        await isolated.query(SQL);
        expect(
          (
            await isolated.query(
              "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'push_deliveries_decision_unique'",
            )
          ).rows[0]?.indexdef,
        ).toContain("(user_id, task_id, transition_key)");
        expect(
          (
            await isolated.query(
              "SELECT user_id::text, following, source FROM task_notification_followers ORDER BY user_id",
            )
          ).rows,
        ).toEqual(
          [messageUser, commentUser]
            .sort()
            .map((userId) => ({ user_id: userId, following: true, source: "participation" })),
        );

        await isolated.query(
          "INSERT INTO task_notification_followers (user_id, task_id, following, source) VALUES ($1, $2, FALSE, 'explicit')",
          [optedOutUser, taskId],
        );
        await expect(
          isolated.query(
            "UPDATE task_notification_followers SET source = 'participation' WHERE user_id = $1 AND task_id = $2",
            [optedOutUser, taskId],
          ),
        ).rejects.toMatchObject({ constraint: "task_notification_followers_participation_enabled_check" });
        await isolated.query(
          "INSERT INTO agent_messages (id, session_id, role, message_type, content) VALUES ($1, $2, 'user', 'message', $3)",
          [randomUUID(), sessionId, { text: "still opted out", author: { id: optedOutUser } }],
        );
        expect(
          (
            await isolated.query(
              "SELECT following, source FROM task_notification_followers WHERE user_id = $1 AND task_id = $2",
              [optedOutUser, taskId],
            )
          ).rows,
        ).toEqual([{ following: false, source: "explicit" }]);

        await isolated.query("INSERT INTO agent_task_comments (id, task_id, author_id) VALUES ($1, $2, $3)", [
          randomUUID(),
          taskId,
          triggerCommentUser,
        ]);
        expect(
          (
            await isolated.query(
              "SELECT following, source FROM task_notification_followers WHERE user_id = $1 AND task_id = $2",
              [triggerCommentUser, taskId],
            )
          ).rows,
        ).toEqual([{ following: true, source: "participation" }]);

        await isolated.query(
          "INSERT INTO push_deliveries (user_id, task_id, transition_key) VALUES ($1, $3, 'same-transition'), ($2, $3, 'same-transition')",
          [messageUser, commentUser, taskId],
        );

        await isolated.query(
          "INSERT INTO agent_task_comments (id, task_id, author_id, deleted_at) VALUES ($1, $2, $3, NOW())",
          [randomUUID(), taskId, deletedCommentUser],
        );
        expect(
          (
            await isolated.query(
              "SELECT count(*)::int AS count FROM task_notification_followers WHERE user_id = $1 AND task_id = $2",
              [deletedCommentUser, taskId],
            )
          ).rows,
        ).toEqual([{ count: 0 }]);

        await isolated.query("DELETE FROM agent_messages");
        await isolated.query("DELETE FROM agent_task_comments");
        await isolated.query("DELETE FROM agent_sessions");
        await isolated.query("DELETE FROM tasks WHERE id = $1", [taskId]);
        expect((await isolated.query("SELECT count(*)::int AS count FROM task_notification_followers")).rows).toEqual([
          { count: 0 },
        ]);
        await isolated.query("DELETE FROM push_deliveries");
        await isolated.query(DOWN_SQL);
        expect((await isolated.query("SELECT to_regclass('task_notification_followers') AS name")).rows).toEqual([
          { name: null },
        ]);
      } finally {
        await isolated.end();
        await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      }
    },
    20_000,
  );
});
