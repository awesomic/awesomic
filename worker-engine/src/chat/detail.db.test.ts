import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { isDbReachable } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { getChatDetail } from "./detail.ts";
import { createGroupChat } from "./groups.ts";

// Real rows; skips without a database (REQUIRE_DB=1 turns the skip into a failure).
const DB_AVAILABLE = await isDbReachable();

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
const team = randomUUID(),
  project = randomUUID();
const owner = randomUUID(),
  viewer = randomUUID(),
  removed = randomUUID(),
  third = randomUUID(),
  fourth = randomUUID();
const users = [owner, viewer, removed, third, fourth];
const dm = randomUUID();
let group: string, thread: string, root: string;
const actor = (id: string): AuthContext => ({
  userId: id,
  userRole: "user",
  teamId: team,
  teamRole: id === owner ? "owner" : "member",
  email: `${id}@test.local`,
  name: "Detail person",
  sessionToken: "test",
  teamName: "Details",
});

describe.skipIf(!DB_AVAILABLE)("detail (real PostgreSQL)", () => {
  beforeAll(async () => {
    await pool.query("INSERT INTO teams(id,name,slug) VALUES($1::uuid,'Details',$1::text)", [team]);
    for (const id of users) {
      await pool.query(
        "INSERT INTO users(id,email,name,avatar_url,job_title,team_id) VALUES($1,$2,$3,'/avatar.png','Product designer',$4)",
        [id, `${id}@test.local`, id === viewer ? "Viewer" : "Person", team],
      );
      await pool.query("INSERT INTO memberships(team_id,user_id,role) VALUES($1,$2,$3)", [
        team,
        id,
        id === owner ? "owner" : "member",
      ]);
    }
    await pool.query(
      "INSERT INTO projects(id,team_id,name,slug,created_by,default_access) VALUES($1::uuid,$2,'Details project',$1::text,$3,'edit')",
      [project, team, owner],
    );
    await pool.query("INSERT INTO project_collaborators(project_id,user_id,role) VALUES($1,$2,'viewer')", [
      project,
      viewer,
    ]);
    group = (
      await createGroupChat(pool, actor(owner), {
        title: "Secret group",
        projectId: project,
        memberIds: [viewer, removed, third, fourth],
      })
    ).chat.id;
    root = (
      await pool.query(
        "INSERT INTO chat_messages(task_id,kind,body,author_user_id) VALUES($1,'message','My message',$2) RETURNING id",
        [group, owner],
      )
    ).rows[0].id;
    thread = (
      await pool.query(
        "INSERT INTO tasks(kind,project_id,team_id,parent_task_id,root_message_id,title,created_by) VALUES('thread',$1,$2,$3,$4,'Secret thread',$5) RETURNING id",
        [project, team, group, root, owner],
      )
    ).rows[0].id;
    await pool.query("UPDATE task_members SET left_at=NOW() WHERE task_id=$1 AND user_id=$2", [group, removed]);
    await pool.query("INSERT INTO tasks(id,kind,team_id,created_by,dm_key) VALUES($1,'dm',$2,$3,$4)", [
      dm,
      team,
      owner,
      [owner, viewer].sort().join(":"),
    ]);
    await pool.query("INSERT INTO task_members(task_id,user_id) VALUES($1,$2),($1,$3)", [dm, owner, viewer]);
  });
  afterAll(async () => {
    await pool.query("DELETE FROM tasks WHERE project_id=$1 OR id=$2", [project, dm]);
    await pool.query("DELETE FROM projects WHERE id=$1", [project]);
    await pool.query("DELETE FROM memberships WHERE team_id=$1", [team]);
    await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [users]);
    await pool.query("DELETE FROM teams WHERE id=$1", [team]);
    await pool.end();
  });
  test("group header uses active roster, caps faces, and applies viewer capabilities", async () => {
    const own = await getChatDetail(pool, actor(owner), group);
    expect(own).toMatchObject({
      id: group,
      title: "Secret group",
      kind: "group_chat",
      project: { id: project, name: "Details project" },
      parent: null,
      dm_peer: null,
      member_count: 4,
      my_role: "owner",
      can_edit: true,
      can_run_agents: true,
    });
    expect(own.faces).toHaveLength(3);
    expect(own.faces.some((person) => person.id === removed)).toBe(false);
    expect(own.seen).toBeNull();
    const readOnly = await getChatDetail(pool, actor(viewer), group);
    expect(readOnly).toMatchObject({ my_role: "member", can_edit: false, can_run_agents: false });
  });
  test("thread header inherits membership and includes its authorized parent and root", async () => {
    const detail = await getChatDetail(pool, actor(viewer), thread);
    expect(detail).toMatchObject({
      parent: { id: group, title: "Secret group" },
      root_message_id: root,
      member_count: 4,
      my_role: "member",
      can_run_agents: false,
    });
  });
  test("removed members receive no group or thread detail", async () => {
    await expect(getChatDetail(pool, actor(removed), group)).rejects.toMatchObject({
      code: "NOT_A_MEMBER",
      statusCode: 403,
    });
    await expect(getChatDetail(pool, actor(removed), thread)).rejects.toMatchObject({
      code: "NOT_A_MEMBER",
      statusCode: 403,
    });
  });
  test("DM detail returns peer job title and canonical Seen without enabling agents", async () => {
    const message = (
      await pool.query(
        "INSERT INTO chat_messages(task_id,author_user_id,body) VALUES($1,$2,'Hello') RETURNING id,created_at",
        [dm, owner],
      )
    ).rows[0];
    await pool.query(
      "INSERT INTO chat_read_receipts(task_id,user_id,last_read_activity_at,viewed_at) VALUES($1,$2,$3,NOW())",
      [dm, viewer, message.created_at],
    );
    const detail = await getChatDetail(pool, actor(owner), dm);
    expect(detail).toMatchObject({
      project: null,
      parent: null,
      member_count: 2,
      can_edit: false,
      can_run_agents: false,
      dm_peer: { id: viewer, name: "Viewer", avatar_url: "/avatar.png", job_title: "Product designer" },
      seen: { message_id: message.id, user_ids: [viewer] },
    });
  });
});
