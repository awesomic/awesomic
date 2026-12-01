import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { isDbReachable } from "@/__tests__/setup.ts";
import { type ChatAccessSeed, canOpenChat, canSendChat } from "@/projects/chat-access.ts";
import { leaveRemovedMemberGroups } from "../evict-removed-member-chats.ts";

// Real rows; skips without a database (REQUIRE_DB=1 turns the skip into a failure).
const DB_AVAILABLE = await isDbReachable();

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });

describe.skipIf(!DB_AVAILABLE)("removed-group-memberships (real PostgreSQL)", () => {
  afterAll(() => pool.end());

  test("team removal leaves the team's groups, projectless ones included, once, and preserves DM history", async () => {
    const db = await pool.connect();
    await db.query("BEGIN");
    try {
      const owner = randomUUID(),
        member = randomUUID();
      const team = randomUUID(),
        otherTeam = randomUUID();
      const project = randomUUID(),
        otherProject = randomUUID(),
        foreignProject = randomUUID();
      for (const id of [team, otherTeam]) {
        await db.query("INSERT INTO teams(id,name,slug) VALUES($1::uuid,'Removal',$1::text)", [id]);
      }
      for (const id of [owner, member]) {
        await db.query("INSERT INTO users(id,email) VALUES($1,$2)", [id, `${id}@test.local`]);
        await db.query("INSERT INTO memberships(team_id,user_id,role) VALUES($1,$2,'member')", [team, id]);
      }
      for (const [id, teamId] of [
        [project, team],
        [otherProject, team],
        [foreignProject, otherTeam],
      ]) {
        await db.query(
          "INSERT INTO projects(id,team_id,name,slug,created_by) VALUES($1::uuid,$2,'Removal',$1::text,$3)",
          [id, teamId, owner],
        );
      }
      const group = randomUUID(),
        otherGroup = randomUUID(),
        projectlessGroup = randomUUID(),
        foreignGroup = randomUUID(),
        dm = randomUUID();
      for (const [id, projectId, teamId] of [
        [group, project, team],
        [otherGroup, otherProject, team],
        [projectlessGroup, null, team],
        [foreignGroup, foreignProject, otherTeam],
        [dm, null, team],
      ]) {
        await db.query(
          "INSERT INTO tasks(id,kind,project_id,team_id,created_by,title,dm_key) VALUES($1,$2,$3,$4,$5,'Removal',$6)",
          [
            id,
            id === dm ? "dm" : "group_chat",
            projectId,
            teamId,
            owner,
            id === dm ? [owner, member].sort().join(":") : null,
          ],
        );
        await db.query("INSERT INTO task_members(task_id,user_id) VALUES($1,$2)", [id, member]);
      }
      await db.query("DELETE FROM memberships WHERE team_id=$1 AND user_id=$2", [team, member]);
      expect((await leaveRemovedMemberGroups(db, { teamId: team, userId: member })).sort()).toEqual(
        [group, otherGroup, projectlessGroup].sort(),
      );
      expect(await leaveRemovedMemberGroups(db, { teamId: team, userId: member })).toEqual([]);
      for (const id of [dm, foreignGroup]) {
        expect((await db.query("SELECT left_at FROM task_members WHERE task_id=$1", [id])).rows[0].left_at).toBeNull();
      }
      const left = await db.query(
        "SELECT task_id FROM chat_messages WHERE task_id=ANY($1::uuid[]) AND metadata->>'event'='left'",
        [[group, otherGroup, projectlessGroup]],
      );
      expect(left.rows).toHaveLength(3);
      const chat: ChatAccessSeed = {
        id: dm,
        kind: "dm",
        projectId: null,
        teamId: team,
        createdBy: owner,
        parentTaskId: null,
      };
      const actor = { userId: member, userRole: "user", teamId: null, teamRole: null };
      expect(await canOpenChat(db, chat, actor)).toBe(true);
      expect(await canSendChat(db, chat, actor)).toEqual({ ok: false, code: "NOT_CONNECTED" });
    } finally {
      await db.query("ROLLBACK");
      db.release();
    }
  });
});
