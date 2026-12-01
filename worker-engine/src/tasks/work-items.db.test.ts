import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import pg from "pg";
import { isDbReachable } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createWorkItem, getWorkItem, linkWorkItemChat, patchWorkItem, unlinkWorkItemChat } from "./work-items.ts";

// Real rows; skips without a database (REQUIRE_DB=1 turns the skip into a failure).
const DB_AVAILABLE = await isDbReachable();

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
let team: string, user: string, project: string, ctx: AuthContext;

describe.skipIf(!DB_AVAILABLE)("work-items (real PostgreSQL)", () => {
  beforeEach(async () => {
    team = crypto.randomUUID();
    user = crypto.randomUUID();
    project = crypto.randomUUID();
    await pool.query("INSERT INTO teams(id,name,slug)VALUES($1::uuid,'Items',$1::text)", [team]);
    await pool.query("INSERT INTO users(id,email,team_id)VALUES($1,$2,$3)", [user, `${user}@test.local`, team]);
    await pool.query("INSERT INTO memberships(user_id,team_id,role)VALUES($1,$2,'owner')", [user, team]);
    await pool.query("INSERT INTO projects(id,team_id,created_by,name,slug)VALUES($1::uuid,$2,$3,'Items',$1::text)", [
      project,
      team,
      user,
    ]);
    ctx = {
      userId: user,
      userRole: "client",
      teamId: team,
      teamRole: "owner",
      email: `${user}@test.local`,
      name: "Owner",
    } as AuthContext;
  });
  afterEach(async () => {
    await pool.query("DELETE FROM work_items WHERE team_id=$1", [team]);
    await pool.query("DELETE FROM tasks WHERE team_id=$1", [team]);
    await pool.query("DELETE FROM teams WHERE id=$1", [team]);
    await pool.query("DELETE FROM users WHERE id=$1", [user]);
  });
  afterAll(() => pool.end());
  const create = () => createWorkItem(pool, ctx, { project_id: project, title: "Task", description: "A brief" });
  test("create without start keeps exactly one empty primary chat", async () => {
    const result = await create();
    const detail = await getWorkItem(pool, ctx, result.work_item.id);
    expect(detail.chats).toHaveLength(1);
    expect(detail.work_item.description).toBe("A brief");
    const chat = (await pool.query("SELECT status FROM tasks WHERE id=$1", [result.primary_chat_id])).rows[0];
    expect(chat.status).toBe("draft");
    expect(
      (await pool.query("SELECT 1 FROM agent_sessions WHERE task_id=$1", [result.primary_chat_id])).rows,
    ).toHaveLength(0);
  });
  test("optimistic version conflict and completion reopening remain coherent", async () => {
    const { work_item: w } = await create();
    const changed = await patchWorkItem(pool, ctx, w.id, { version: 1, stage: "done" });
    expect(changed.work_item.completed_at).not.toBeNull();
    await expect(patchWorkItem(pool, ctx, w.id, { version: 1, title: "Stale" })).rejects.toMatchObject({
      statusCode: 409,
    });
    const reopened = await patchWorkItem(pool, ctx, w.id, { version: 2, stage: "todo" });
    expect(reopened.work_item.completed_at).toBeNull();
  });
  test("double Track is idempotent and primary link cannot be removed", async () => {
    const { work_item: w } = await create();
    const again = await createWorkItem(pool, ctx, { chat_id: w.id, project_id: project });
    expect(again.work_item.id).toBe(w.id);
    expect(again.created).toBe(false);
    const detail = await getWorkItem(pool, ctx, w.id);
    await expect(unlinkWorkItemChat(pool, ctx, w.id, detail.chats[0]!.id)).rejects.toMatchObject({ statusCode: 409 });
  });
  test("related links retain chat when unlinked; untrack retains primary chat", async () => {
    const first = await create(),
      second = await create();
    const { link } = await linkWorkItemChat(pool, ctx, first.work_item.id, second.primary_chat_id);
    await unlinkWorkItemChat(pool, ctx, first.work_item.id, link.id);
    expect((await getWorkItem(pool, ctx, first.work_item.id)).chats).toHaveLength(1);
    await patchWorkItem(pool, ctx, first.work_item.id, { version: 1, archived: true });
    expect(
      (await pool.query("SELECT archived_at FROM tasks WHERE id=$1", [first.primary_chat_id])).rows[0].archived_at,
    ).toBeNull();
  });
  test("failed create leaves neither task nor work item", async () => {
    await expect(
      createWorkItem(pool, ctx, {
        project_id: project,
        title: "Task",
        assignee: { kind: "person", user_id: crypto.randomUUID() },
      }),
    ).rejects.toThrow();
    expect((await pool.query("SELECT 1 FROM tasks WHERE project_id=$1", [project])).rows).toHaveLength(0);
  });
  test("hidden linked group exposes only hidden count even for project editor", async () => {
    const { work_item: w } = await create();
    const chat = crypto.randomUUID();
    await pool.query(
      "INSERT INTO tasks(id,kind,team_id,project_id,created_by,title)VALUES($1,'group_chat',$2,$3,$4,'Secret group')",
      [chat, team, project, user],
    );
    await pool.query(
      "INSERT INTO work_item_chats(work_item_id,chat_id,role,linked_via,linked_by)VALUES($1,$2,'related','manual',$3)",
      [w.id, chat, user],
    );
    const detail = await getWorkItem(pool, ctx, w.id);
    expect(detail.hidden_chats.count).toBe(1);
    expect(JSON.stringify(detail)).not.toContain("Secret group");
  });
  test("deleting an assignee retains the task with a valid unassigned shape", async () => {
    const peer = crypto.randomUUID();
    await pool.query("INSERT INTO users(id,email,team_id)VALUES($1,$2,$3)", [peer, `${peer}@test.local`, team]);
    await pool.query("INSERT INTO memberships(user_id,team_id,role)VALUES($1,$2,'member')", [peer, team]);
    const result = await createWorkItem(pool, ctx, {
      project_id: project,
      title: "Retained",
      assignee: { kind: "person", user_id: peer },
    });
    await pool.query("DELETE FROM users WHERE id=$1", [peer]);
    const row = (
      await pool.query("SELECT assignee_kind,assignee_user_id FROM work_items WHERE id=$1", [result.work_item.id])
    ).rows[0];
    expect(row).toEqual({ assignee_kind: null, assignee_user_id: null });
  });
  test("project viewer reads task metadata but cannot create or mutate tasks", async () => {
    const { work_item: w } = await create();
    const viewer = crypto.randomUUID();
    await pool.query("INSERT INTO users(id,email,team_id)VALUES($1,$2,$3)", [viewer, `${viewer}@test.local`, team]);
    await pool.query("INSERT INTO memberships(user_id,team_id,role)VALUES($1,$2,'member')", [viewer, team]);
    await pool.query("UPDATE projects SET visibility='private' WHERE id=$1", [project]);
    await pool.query("INSERT INTO project_collaborators(project_id,user_id,role)VALUES($1,$2,'viewer')", [
      project,
      viewer,
    ]);
    const actor = { ...ctx, userId: viewer, teamRole: "member" };
    expect((await getWorkItem(pool, actor, w.id)).work_item.id).toBe(w.id);
    await expect(createWorkItem(pool, actor, { project_id: project, title: "Forbidden" })).rejects.toMatchObject({
      statusCode: 403,
    });
    await expect(patchWorkItem(pool, actor, w.id, { version: 1, title: "Forbidden" })).rejects.toMatchObject({
      statusCode: 403,
    });
    await pool.query("DELETE FROM users WHERE id=$1", [viewer]);
  });
  test("Track inherits a non-DM project when omitted", async () => {
    const { work_item: w } = await create();
    const result = await createWorkItem(pool, ctx, { chat_id: w.id });
    expect(result.work_item.id).toBe(w.id);
    expect(result.work_item.project_id).toBe(project);
  });
  test("a group whose project was deleted tracks like a projectless group", async () => {
    const gone = crypto.randomUUID();
    const group = crypto.randomUUID();
    await pool.query(
      "INSERT INTO projects(id,team_id,created_by,name,slug,status)VALUES($1::uuid,$2,$3,'Gone',$1::text,'archived')",
      [gone, team, user],
    );
    await pool.query(
      "INSERT INTO tasks(id,team_id,project_id,kind,title,created_by)VALUES($1,$2,$3,'group_chat','Group',$4)",
      [group, team, gone, user],
    );
    await pool.query("INSERT INTO task_members(task_id,user_id,role)VALUES($1,$2,'owner')", [group, user]);
    try {
      const tracked = await createWorkItem(pool, ctx, { chat_id: group, project_id: project });
      expect(tracked.work_item.project_id).toBe(project);
    } finally {
      await pool.query("DELETE FROM work_items WHERE team_id=$1", [team]);
      await pool.query("DELETE FROM tasks WHERE id=$1", [group]);
      await pool.query("DELETE FROM projects WHERE id=$1", [gone]);
    }
  });
  test("retracking an untracked chat restores the same task and primary link", async () => {
    const { work_item: w } = await create();
    await patchWorkItem(pool, ctx, w.id, { version: 1, archived: true });
    const restored = await createWorkItem(pool, ctx, { chat_id: w.id });
    expect(restored.work_item.id).toBe(w.id);
    expect(restored.work_item.archived_at).toBeNull();
    expect(restored.work_item.version).toBe(3);
    expect((await getWorkItem(pool, ctx, w.id)).chats).toHaveLength(1);
  });
});
