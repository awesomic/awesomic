import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import pg from "pg";
import { isDbReachable } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { readWorkItemBoard } from "./work-item-board.ts";
import { listWorkItemTaskCards } from "./work-item-task-list.ts";

// Real rows; skips without a database (REQUIRE_DB=1 turns the skip into a failure).
const DB_AVAILABLE = await isDbReachable();

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
let team: string, user: string, project: string, other: string, ctx: AuthContext;

describe.skipIf(!DB_AVAILABLE)("work-item-task-list (real PostgreSQL)", () => {
  beforeEach(async () => {
    [team, user, project, other] = Array.from({ length: 4 }, () => crypto.randomUUID()) as [
      string,
      string,
      string,
      string,
    ];
    await pool.query("INSERT INTO teams(id,name,slug)VALUES($1::uuid,'Lists',$1::text)", [team]);
    await pool.query("INSERT INTO users(id,email,team_id)VALUES($1,$2,$3)", [user, `${user}@test.local`, team]);
    await pool.query("INSERT INTO memberships(user_id,team_id,role)VALUES($1,$2,'owner')", [user, team]);
    for (const id of [project, other])
      await pool.query("INSERT INTO projects(id,team_id,created_by,name,slug)VALUES($1::uuid,$2,$3,'Lists',$1::text)", [
        id,
        team,
        user,
      ]);
    ctx = { userId: user, userRole: "user", teamId: team, teamRole: "owner" } as AuthContext;
  });
  afterEach(async () => {
    await pool.query("DELETE FROM work_items WHERE team_id=$1", [team]);
    await pool.query("DELETE FROM tasks WHERE team_id=$1", [team]);
    await pool.query("DELETE FROM teams WHERE id=$1", [team]);
    await pool.query("DELETE FROM users WHERE id=$1", [user]);
  });
  afterAll(() => pool.end());
  async function item(stage = "todo", projectId = project) {
    const id = crypto.randomUUID();
    await pool.query(
      "INSERT INTO work_items(id,team_id,project_id,title,description,stage,completed_at,created_by,created_via)VALUES($1,$2,$3,$4,'Unique details',$5,CASE WHEN $5='done' THEN now() ELSE NULL END,$6,'board')",
      [id, team, projectId, `Item ${stage}`, stage, user],
    );
    return id;
  }
  test("task cards map every stage, count active related and primary chats once, and return a single query", async () => {
    const stages = ["todo", "in_progress", "needs_review", "done", "blocked", "on_hold"];
    const ids = await Promise.all(stages.map((s) => item(s)));
    await pool.query("UPDATE work_items SET assignee_kind='person',assignee_user_id=$2 WHERE id=$1", [ids[0], user]);
    const chats = Array.from({ length: 3 }, () => crypto.randomUUID());
    for (const id of chats)
      await pool.query("INSERT INTO tasks(id,team_id,project_id,created_by,title)VALUES($1,$2,$3,$4,'Chat')", [
        id,
        team,
        project,
        user,
      ]);
    for (const [i, id] of chats.entries())
      await pool.query(
        "INSERT INTO work_item_chats(work_item_id,chat_id,role,linked_via,unlinked_at)VALUES($1,$2,$3,'manual',CASE WHEN $4 THEN now() ELSE NULL END)",
        [ids[0], id, i === 0 ? "primary" : "related", i === 2],
      );
    let queries = 0;
    const start = performance.now();
    const rows = await listWorkItemTaskCards(
      {
        query: ((...args: unknown[]) => {
          queries++;
          return Reflect.apply(pool.query, pool, args);
        }) as typeof pool.query,
      },
      ctx,
      { limit: 30 },
    );
    expect(queries).toBe(1);
    expect(Object.fromEntries(rows.map((r) => [r.stage, r.status]))).toEqual({
      todo: "draft",
      in_progress: "running",
      needs_review: "review",
      done: "completed",
      blocked: "failed",
      on_hold: "on_hold",
    });
    expect(rows.find((r) => r.id === ids[0])).toMatchObject({
      chat_count: 2,
      source: "human",
      primary_chat_id: chats[0],
    });
    console.log(
      JSON.stringify({
        scenario: "work_item_task_cards",
        rows: rows.length,
        queries,
        elapsed_ms: performance.now() - start,
      }),
    );
  });
  test("task projection narrows project, status, escaped search and cursor before pagination", async () => {
    const first = await item("todo");
    await item("done");
    await item("todo", other);
    const rows = await listWorkItemTaskCards(pool, ctx, {
      limit: 20,
      projectId: project,
      status: ["draft"],
      search: "Unique details",
    });
    expect(rows.map((r) => r.id)).toEqual([first]);
    expect(await listWorkItemTaskCards(pool, ctx, { limit: 20, projectId: project, search: "%" })).toHaveLength(0);
    const all = await listWorkItemTaskCards(pool, ctx, { limit: 1 });
    const anchor = all[0];
    if (!anchor) throw new Error("Missing cursor fixture");
    const next = await listWorkItemTaskCards(pool, ctx, {
      limit: 10,
      cursor: { lastActivityAt: anchor.last_activity_at, id: anchor.id },
    });
    expect(next).toHaveLength(2);
    expect(next.some((r) => r.id === anchor.id)).toBe(false);
  });
  test("a related visible chat never grants visibility to a private work item", async () => {
    const id = await item();
    const outsider = crypto.randomUUID(),
      chat = crypto.randomUUID();
    await pool.query("INSERT INTO users(id,email,team_id)VALUES($1,$2,$3)", [outsider, `${outsider}@test.local`, team]);
    await pool.query("INSERT INTO memberships(user_id,team_id,role)VALUES($1,$2,'member')", [outsider, team]);
    await pool.query("UPDATE projects SET visibility='private' WHERE id=$1", [project]);
    await pool.query("INSERT INTO tasks(id,team_id,created_by,title)VALUES($1,$2,$3,'Related chat')", [
      chat,
      team,
      outsider,
    ]);
    await pool.query(
      "INSERT INTO work_item_chats(work_item_id,chat_id,role,linked_via)VALUES($1,$2,'related','manual')",
      [id, chat],
    );
    expect(await listWorkItemTaskCards(pool, { ...ctx, userId: outsider, teamRole: "member" }, { limit: 20 })).toEqual(
      [],
    );
    await pool.query("DELETE FROM memberships WHERE user_id=$1", [outsider]);
    await pool.query("DELETE FROM users WHERE id=$1", [outsider]);
  });

  test("task cards follow latest linked-chat activity instead of metadata edits", async () => {
    const older = await item();
    const newer = await item();
    const chat = crypto.randomUUID();
    await pool.query("UPDATE work_items SET updated_at='2026-01-01' WHERE id=$1", [older]);
    await pool.query(
      "INSERT INTO tasks(id,team_id,project_id,created_by,title,last_activity_at)VALUES($1,$2,$3,$4,'New message','2030-01-01')",
      [chat, team, project, user],
    );
    await pool.query(
      "INSERT INTO work_item_chats(work_item_id,chat_id,role,linked_via)VALUES($1,$2,'primary','manual')",
      [older, chat],
    );
    const rows = await listWorkItemTaskCards(pool, ctx, { limit: 20 });
    expect(rows.map((r) => r.id)).toEqual([older, newer]);
    expect(rows[0]?.unread).toBe(true);
    expect(rows[0]?.project_name).toBe("Lists");
  });

  test("hidden related DM does not leak into board or list counts, unread or activity", async () => {
    const id = await item();
    const visible = crypto.randomUUID(),
      hidden = crypto.randomUUID();
    await pool.query(
      "INSERT INTO tasks(id,team_id,project_id,created_by,title,last_activity_at)VALUES($1,$2,$3,$4,'Visible','2020-01-01')",
      [visible, team, project, user],
    );
    await pool.query(
      "INSERT INTO tasks(id,kind,dm_key,team_id,created_by,title,last_activity_at)VALUES($1,'dm',$2,$3,$4,'Secret','2090-01-01')",
      [hidden, `${crypto.randomUUID()}:${crypto.randomUUID()}`, team, user],
    );
    await pool.query(
      "INSERT INTO work_item_chats(work_item_id,chat_id,role,linked_via)VALUES($1,$2,'primary','manual'),($1,$3,'related','manual')",
      [id, visible, hidden],
    );
    await pool.query(
      "INSERT INTO chat_read_receipts(user_id,task_id,last_read_activity_at,viewed_at)VALUES($1,$2,'2080-01-01','2080-01-01')",
      [user, visible],
    );
    const list = await listWorkItemTaskCards(pool, ctx, { limit: 30 });
    expect(list.find((r) => r.id === id)).toMatchObject({ chat_count: 1, primary_chat_id: visible, unread: false });
    expect(new Date(list.find((r) => r.id === id)!.last_activity_at).getFullYear()).toBeLessThan(2090);
    const board = await readWorkItemBoard(pool, ctx, [], null, 0, 30, null);
    expect(board.find((r) => r.card.id === id)?.card).toMatchObject({
      chat_count: 1,
      primary_chat_id: visible,
      unread: false,
    });
    expect(new Date(board.find((r) => r.card.id === id)!.card.last_activity_at).getFullYear()).toBeLessThan(2090);
    await pool.query("UPDATE work_items SET assignee_kind='person',assignee_user_id=$2 WHERE id=$1", [id, user]);
    const reassigned = await readWorkItemBoard(pool, ctx, [], null, 0, 30, null);
    expect(reassigned.find((r) => r.card.id === id)?.card.participants).toMatchObject([
      { kind: "teammate", id: user, state: "assigned" },
    ]);
  });
});
