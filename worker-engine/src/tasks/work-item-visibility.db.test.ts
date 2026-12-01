import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { isDbReachable } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { canSeeWorkItem, workItemVisibleToUserSql } from "./work-item-visibility.ts";

// Real rows; skips without a database (REQUIRE_DB=1 turns the skip into a failure).
const DB_AVAILABLE = await isDbReachable();

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
const team = randomUUID(),
  owner = randomUUID(),
  peer = randomUUID(),
  project = randomUUID(),
  otherProject = randomUUID(),
  chat = randomUUID(),
  item = randomUUID();
const actor: AuthContext = {
  userId: peer,
  email: "peer@test.local",
  name: "Peer",
  sessionToken: "fixture",
  userRole: "user",
  teamId: team,
  teamName: "Visibility",
  teamRole: "member",
};

describe.skipIf(!DB_AVAILABLE)("work-item-visibility (real PostgreSQL)", () => {
  beforeAll(async () => {
    await pool.query("INSERT INTO teams(id,name,slug)VALUES($1::uuid,'Visibility',$1::text)", [team]);
    for (const user of [owner, peer]) {
      await pool.query("INSERT INTO users(id,email,team_id)VALUES($1,$2,$3)", [user, `${user}@test.local`, team]);
      await pool.query("INSERT INTO memberships(team_id,user_id,role)VALUES($1,$2,'member')", [team, user]);
    }
    for (const id of [project, otherProject])
      await pool.query(
        "INSERT INTO projects(id,team_id,created_by,name,slug,visibility)VALUES($1::uuid,$2,$3,'Private',$1::text,'private')",
        [id, team, owner],
      );
    await pool.query("INSERT INTO project_collaborators(project_id,user_id,role)VALUES($1,$2,'viewer')", [
      otherProject,
      peer,
    ]);
    await pool.query(
      "INSERT INTO tasks(id,team_id,project_id,created_by,title,kind)VALUES($1,$2,$3,$4,'Group','group_chat')",
      [chat, team, otherProject, owner],
    );
    await pool.query("INSERT INTO task_members(task_id,user_id)VALUES($1,$2)", [chat, peer]);
    await pool.query("INSERT INTO work_items(id,team_id,project_id,title,created_via)VALUES($1,$2,$3,'Item','board')", [
      item,
      team,
      project,
    ]);
  });
  afterAll(async () => {
    await pool.query("DELETE FROM work_items WHERE team_id=$1", [team]);
    await pool.query("DELETE FROM tasks WHERE team_id=$1", [team]);
    await pool.query("DELETE FROM teams WHERE id=$1", [team]);
    await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [[owner, peer]]);
    await pool.end();
  });
  async function agrees(expected: boolean) {
    expect(await canSeeWorkItem(pool, { id: item }, actor)).toBe(expected);
    const sql = await pool.query(
      `SELECT id FROM work_items w WHERE w.id=$1 AND ${workItemVisibleToUserSql("w", "$2")}`,
      [item, peer],
    );
    expect(sql.rows.length > 0).toBe(expected);
  }
  test("project view, assignment and primary chat grant visibility; related links do not", async () => {
    await agrees(false);
    await pool.query(
      "INSERT INTO work_item_chats(work_item_id,chat_id,role,linked_via)VALUES($1,$2,'related','manual')",
      [item, chat],
    );
    await agrees(false);
    await pool.query("UPDATE work_item_chats SET role='primary' WHERE work_item_id=$1", [item]);
    await agrees(true);
    await pool.query("UPDATE task_members SET left_at=now() WHERE task_id=$1 AND user_id=$2", [chat, peer]);
    await agrees(false);
    await pool.query("UPDATE work_items SET assignee_kind='person',assignee_user_id=$2 WHERE id=$1", [item, peer]);
    await agrees(true);
    await pool.query("UPDATE work_items SET assignee_kind=NULL,assignee_user_id=NULL WHERE id=$1", [item]);
    await pool.query("INSERT INTO project_collaborators(project_id,user_id,role)VALUES($1,$2,'viewer')", [
      project,
      peer,
    ]);
    await agrees(true);
  });
  test("SQL boundary rejects untrusted aliases and arbitrary user expressions", () => {
    expect(() => workItemVisibleToUserSql("w;DROP TABLE users", "$1")).toThrow();
    expect(() => workItemVisibleToUserSql("w", "candidate.user_id")).toThrow();
  });
});
