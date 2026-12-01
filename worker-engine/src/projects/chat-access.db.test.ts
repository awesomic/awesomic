import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { isDbReachable } from "@/__tests__/setup.ts";
import { type ChatAccessSeed, canEditChat, canOpenChat, canSendChat, chatVisibleToUserSql } from "./chat-access.ts";

// Real rows; skips without a database (REQUIRE_DB=1 turns the skip into a failure).
const DB_AVAILABLE = await isDbReachable();

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });

describe.skipIf(!DB_AVAILABLE)("chat-access (real PostgreSQL)", () => {
  afterAll(() => pool.end());
  test("TS and SQL visibility agree for kinds, member classes, scopes and removed grants", async () => {
    const db = await pool.connect();
    await db.query("BEGIN");
    try {
      const team = randomUUID(),
        project = randomUUID(),
        group = randomUUID(),
        dm = randomUUID(),
        agent = randomUUID(),
        thread = randomUUID();
      await db.query("INSERT INTO teams(id,name,slug) VALUES($1::uuid,'Parity',$1::text)", [team]);
      await db.query("INSERT INTO projects(id,team_id,name,slug) VALUES($1::uuid,$2,'Parity',$1::text)", [
        project,
        team,
      ]);
      const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()] as const;
      for (const [i, id] of ids.entries()) {
        await db.query("INSERT INTO users(id,email,team_id,role) VALUES($1,$2,$3,$4)", [
          id,
          `${id}@test.local`,
          team,
          i === 5 ? "admin" : "user",
        ]);
        if (i < 3)
          await db.query("INSERT INTO memberships(team_id,user_id,role) VALUES($1,$2,$3)", [
            team,
            id,
            i === 0 ? "owner" : "member",
          ]);
        if (i === 2)
          await db.query("INSERT INTO project_collaborators(project_id,user_id,role) VALUES($1,$2,'viewer')", [
            project,
            id,
          ]);
      }
      await db.query("UPDATE projects SET created_by=$2 WHERE id=$1", [project, ids[0]]);
      for (const [id, kind, p] of [
        [group, "group_chat", project],
        [dm, "dm", null],
        [agent, "agent", project],
      ] as const) {
        await db.query(
          "INSERT INTO tasks(id,kind,team_id,project_id,created_by,title,dm_key) VALUES($1,$2,$3,$4,$5,'Parity',$6)",
          [id, kind, team, p, ids[0], kind === "dm" ? [...ids.slice(0, 2)].sort().join(":") : null],
        );
      }
      const root = (
        await db.query("INSERT INTO chat_messages(task_id,author_user_id,body) VALUES($1,$2,'Root') RETURNING id", [
          group,
          ids[0],
        ])
      ).rows[0].id;
      await db.query(
        "INSERT INTO tasks(id,kind,team_id,project_id,created_by,parent_task_id,root_message_id,title) VALUES($1,'thread',$2,$3,$4,$5,$6,'Thread')",
        [thread, team, project, ids[0], group, root],
      );
      for (const chat of [group, dm])
        for (const [i, id] of ids.entries())
          if (i !== 5)
            await db.query("INSERT INTO task_members(task_id,user_id,left_at) VALUES($1,$2,$3)", [
              chat,
              id,
              i === 4 ? new Date() : null,
            ]);
      for (const scope of ["own", "team", "all"]) {
        const g = randomUUID();
        await db.query("INSERT INTO team_groups(id,team_id,name,viewer_scope) VALUES($1,$2,$3,$4)", [
          g,
          team,
          scope,
          scope,
        ]);
        await db.query("UPDATE memberships SET group_id=$1 WHERE team_id=$2 AND role='member'", [g, team]);
        for (const [i, userId] of ids.entries())
          for (const [id, kind, projectId] of [
            [group, "group_chat", project],
            [dm, "dm", null],
            [agent, "agent", project],
            [thread, "thread", project],
          ] as const) {
            const actor = {
              userId,
              userRole: i === 5 ? "admin" : "user",
              teamId: i < 3 ? team : null,
              teamRole: i === 0 ? "owner" : i < 3 ? "member" : null,
            };
            // Match the authenticated user's current team only while a membership exists.
            await db.query("UPDATE users SET team_id=$2 WHERE id=$1", [userId, actor.teamId]);
            const chat: ChatAccessSeed = {
              id,
              kind,
              projectId,
              teamId: team,
              createdBy: ids[0],
              parentTaskId: kind === "thread" ? group : null,
            };
            const sql = (
              await db.query(`SELECT ${chatVisibleToUserSql("t", "$2")} AS allowed FROM tasks t WHERE t.id=$1`, [
                id,
                userId,
              ])
            ).rows[0].allowed;
            expect(sql).toBe(await canOpenChat(db, chat, actor));
            if (i === 5 && kind !== "agent") expect(sql).toBe(false);
            if (kind === "thread" && i === 2) expect(await canEditChat(db, chat, actor)).toBe(false);
          }
      }
      const me = { userId: ids[0], userRole: "user", teamId: team, teamRole: "owner" };
      const chat: ChatAccessSeed = {
        id: dm,
        kind: "dm",
        projectId: null,
        teamId: team,
        createdBy: ids[0],
        parentTaskId: null,
      };
      expect(await canSendChat(db, chat, me)).toEqual({ ok: true });
      await db.query("DELETE FROM memberships WHERE user_id<>$1 AND team_id=$2", [ids[0], team]);
      expect(await canOpenChat(db, chat, me)).toBe(true);
      expect(await canSendChat(db, chat, me)).toEqual({ ok: false, code: "NOT_CONNECTED" });
      // A peer with project view remains connected even without a common team membership.
      await db.query("INSERT INTO task_members(task_id,user_id) VALUES($1,$2)", [dm, ids[5]]);
      expect(await canSendChat(db, chat, me)).toEqual({ ok: true });
      // A stale current-team value cannot substitute for actual group project membership.
      await db.query("UPDATE users SET team_id=$2 WHERE id=$1", [ids[3], team]);
      const staleActor = { userId: ids[3], userRole: "user", teamId: team, teamRole: "member" };
      const groupChat: ChatAccessSeed = {
        id: group,
        kind: "group_chat",
        projectId: project,
        teamId: team,
        createdBy: ids[0],
        parentTaskId: null,
      };
      expect(await canOpenChat(db, groupChat, staleActor)).toBe(false);
      expect(
        (
          await db.query(`SELECT ${chatVisibleToUserSql("t", "$2")} AS allowed FROM tasks t WHERE t.id=$1`, [
            group,
            ids[3],
          ])
        ).rows[0].allowed,
      ).toBe(false);
    } finally {
      await db.query("ROLLBACK");
      db.release();
    }
  });
});
