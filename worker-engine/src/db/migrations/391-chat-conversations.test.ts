import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { isDbReachable } from "../../__tests__/setup.ts";

const reachable = await isDbReachable();
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
let db: pg.PoolClient;
let user: string;
let team: string;
let project: string;
let chat: string;

async function rejects(sql: string, values: unknown[], constraint: string) {
  await db.query("SAVEPOINT rejected_row");
  await expect(db.query(sql, values)).rejects.toMatchObject({ constraint });
  await db.query("ROLLBACK TO SAVEPOINT rejected_row");
}

describe.skipIf(!reachable)("chat conversation migration", () => {
  beforeEach(async () => {
    db = await pool.connect();
    await db.query("BEGIN");
    user = randomUUID();
    team = randomUUID();
    project = randomUUID();
    chat = randomUUID();
    await db.query("INSERT INTO users (id,email) VALUES ($1,$2)", [user, `${user}@example.test`]);
    await db.query("INSERT INTO teams (id,name,slug) VALUES ($1::uuid,'Fixture',$1::text)", [team]);
    await db.query("INSERT INTO projects (id,team_id,name,slug) VALUES ($1::uuid,$2,'Fixture',$1::text)", [
      project,
      team,
    ]);
    await db.query(
      "INSERT INTO tasks (id,team_id,project_id,created_by,title,kind,last_activity_at) VALUES ($1,$2,$3,$4,'Fixture','group_chat',now())",
      [chat, team, project, user],
    );
  });
  afterEach(async () => {
    await db.query("ROLLBACK");
    db.release();
  });
  afterAll(() => pool.end());

  test("legacy kind uses a metadata-only default", async () => {
    const row = await db.query(
      "SELECT atthasmissing, attmissingval::text FROM pg_attribute WHERE attrelid='tasks'::regclass AND attname='kind'",
    );
    expect(row.rows[0]).toEqual({ atthasmissing: true, attmissingval: "{agent}" });
    await rejects("UPDATE tasks SET kind='unknown' WHERE id=$1", [chat], "tasks_kind_check");
    await rejects("UPDATE tasks SET kind='thread' WHERE id=$1", [chat], "tasks_thread_shape_check");
    await rejects("UPDATE tasks SET title=' ' WHERE id=$1", [chat], "tasks_group_title_check");
    await rejects("UPDATE tasks SET dm_key='invalid' WHERE id=$1", [chat], "tasks_dm_key_check");
  });

  test("system lines validate their event and never bump activity", async () => {
    const before = await db.query("SELECT last_activity_at FROM tasks WHERE id=$1", [chat]);
    await rejects(
      "INSERT INTO chat_messages (task_id,kind) VALUES ($1,'system')",
      [chat],
      "chat_messages_system_event_check",
    );
    await db.query("INSERT INTO task_members (task_id,user_id,invited_by) VALUES ($1,$2,$2)", [chat, user]);
    await db.query("UPDATE task_members SET left_at=now() WHERE task_id=$1", [chat]);
    await db.query("UPDATE task_members SET left_at=NULL WHERE task_id=$1", [chat]);
    const lines = await db.query(
      "SELECT metadata->>'event' AS event FROM chat_messages WHERE task_id=$1 ORDER BY created_at,id",
      [chat],
    );
    expect(lines.rows.filter((r) => r.event === "joined")).toHaveLength(2);
    expect(lines.rows.filter((r) => r.event === "left")).toHaveLength(1);
    expect((await db.query("SELECT last_activity_at FROM tasks WHERE id=$1", [chat])).rows).toEqual(before.rows);
  });

  test("messages require valid authors, body, metadata and mentions", async () => {
    await rejects(
      "INSERT INTO chat_messages (task_id,body) VALUES ($1,'orphan')",
      [chat],
      "chat_messages_author_check",
    );
    await rejects(
      "INSERT INTO chat_messages (task_id,author_user_id,body) VALUES ($1,$2,repeat('x',50001))",
      [chat, user],
      "chat_messages_body_length_check",
    );
    await rejects(
      "INSERT INTO chat_messages (task_id,author_user_id,metadata) VALUES ($1,$2,'[]')",
      [chat, user],
      "chat_messages_metadata_check",
    );
    await rejects(
      "INSERT INTO chat_messages (task_id,author_user_id,mentioned_user_ids) VALUES ($1,$2,array_fill($2::uuid,ARRAY[21]))",
      [chat, user],
      "chat_messages_mentions_check",
    );
    await rejects(
      "INSERT INTO task_members (task_id,user_id,role) VALUES ($1,$2,'admin')",
      [chat, user],
      "task_members_role_check",
    );
  });

  test("people messages stamp server time, advance the clock and survive refresh", async () => {
    const sent = await db.query(
      "INSERT INTO chat_messages (task_id,author_user_id,body,created_at) VALUES ($1,$2,'hello','2000-01-01') RETURNING created_at",
      [chat, user],
    );
    await db.query("SELECT refresh_task_last_activity_at($1)", [chat]);
    const activity = await db.query("SELECT last_activity_at FROM tasks WHERE id=$1", [chat]);
    expect(activity.rows[0].last_activity_at.getTime()).toBeGreaterThanOrEqual(sent.rows[0].created_at.getTime());
    expect(sent.rows[0].created_at.getUTCFullYear()).toBeGreaterThan(2000);
  });

  test("root messages cannot be deleted alone; group deletion cascades its thread", async () => {
    const root = randomUUID();
    const thread = randomUUID();
    await db.query("INSERT INTO chat_messages (id,task_id,author_user_id,body) VALUES ($1,$2,$3,'run')", [
      root,
      chat,
      user,
    ]);
    await db.query(
      "INSERT INTO tasks (id,team_id,project_id,title,kind,parent_task_id,root_message_id,last_activity_at) VALUES ($1,$2,$3,'Thread','thread',$4,$5,now())",
      [thread, team, project, chat, root],
    );
    await rejects("DELETE FROM chat_messages WHERE id=$1", [root], "tasks_root_message_fk");
    await db.query("DELETE FROM tasks WHERE id=$1", [chat]);
    expect((await db.query("SELECT id FROM tasks WHERE id=$1", [thread])).rowCount).toBe(0);
  });

  // Migration 410 replaced the archive trigger: a deleted project only disconnects from its groups.
  test("project deletion disconnects groups, and account deletion detaches messages", async () => {
    await db.query("INSERT INTO chat_messages (task_id,author_user_id,body) VALUES ($1,$2,'hello')", [chat, user]);
    await db.query("DELETE FROM users WHERE id=$1", [user]);
    expect(
      (await db.query("SELECT author_user_id,author_detached_reason FROM chat_messages WHERE task_id=$1", [chat])).rows,
    ).toEqual([{ author_user_id: null, author_detached_reason: "account_deleted" }]);
    await db.query("DELETE FROM projects WHERE id=$1", [project]);
    const row = (await db.query("SELECT project_id,archived_at FROM tasks WHERE id=$1", [chat])).rows[0];
    expect(row.project_id).toBeNull();
    expect(row.archived_at).toBeNull();
  });
  test("run summaries reject inconsistent pending state and invalid fields", async () => {
    for (const [field, value, constraint] of [
      ["agent_provider", "invalid", "provider"],
      ["agent_model", "x".repeat(81), "model"],
      ["status", "invalid", "status"],
      ["cause", "Bad Cause", "cause"],
      ["steps", -1, "steps"],
      ["status", "needs_input", "needs"],
    ] as const) {
      await rejects(
        `INSERT INTO chat_run_summaries (task_id,agent_provider,status,${field === "agent_provider" || field === "status" ? "updated_at" : field}) VALUES ($1,${field === "agent_provider" ? "$2" : "'claude'"},${field === "status" ? "$2" : "'done'"},${field === "agent_provider" || field === "status" ? "now()" : "$2"})`,
        [chat, value],
        `chat_run_summaries_${constraint}_check`,
      );
    }
    await db.query(
      "INSERT INTO chat_run_summaries (task_id,agent_provider,status,pending_question_ids) VALUES ($1,'claude','needs_input',ARRAY[$2::uuid])",
      [chat, randomUUID()],
    );
  });

  test("work items bound descriptions and enforce one primary per task and per chat", async () => {
    const item = randomUUID();
    await db.query(
      "INSERT INTO work_items (id,team_id,project_id,title,description,created_via) VALUES ($1,$2,$3,'Work',repeat('x',20000),'quick_add')",
      [item, team, project],
    );
    await rejects(
      "UPDATE work_items SET description=repeat('x',20001) WHERE id=$1",
      [item],
      "work_items_description_check",
    );
    await rejects("UPDATE work_items SET stage='done' WHERE id=$1", [item], "work_items_done_shape_check");
    await rejects(
      "UPDATE work_items SET assignee_user_id=$2 WHERE id=$1",
      [item, user],
      "work_items_assignee_shape_check",
    );
    await db.query(
      "INSERT INTO work_item_chats (work_item_id,chat_id,role,linked_via) VALUES ($1,$2,'primary','create')",
      [item, chat],
    );
    const second = randomUUID();
    await db.query(
      "INSERT INTO work_items (id,team_id,project_id,title,created_via) VALUES ($1,$2,$3,'Other','track')",
      [second, team, project],
    );
    await rejects(
      "INSERT INTO work_item_chats (work_item_id,chat_id,role,linked_via) VALUES ($1,$2,'primary','track')",
      [second, chat],
      "uq_work_item_chats_chat_primary",
    );
  });

  test("notification levels are constrained for preferences and global defaults", async () => {
    await rejects("UPDATE users SET chat_push_default='invalid' WHERE id=$1", [user], "users_chat_push_default_check");
    await rejects(
      "INSERT INTO chat_notification_prefs (user_id,chat_id,level) VALUES ($1,$2,'invalid')",
      [user, chat],
      "chat_notification_prefs_level_check",
    );
    for (const level of ["all", "mentions", "off"]) {
      await db.query(
        "INSERT INTO chat_notification_prefs (user_id,chat_id,level) VALUES ($1,$2,$3) ON CONFLICT (user_id,chat_id) DO UPDATE SET level=excluded.level",
        [user, chat, level],
      );
    }
  });
});
