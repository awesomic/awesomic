import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { isDbReachable } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import {
  chatSidebarCandidatesSql,
  chatSidebarListSql,
  listChatSidebar,
  SIDEBAR_SCOPE_BRANCHES,
} from "./sidebar-feed.ts";

// Real rows; skips without a database (REQUIRE_DB=1 turns the skip into a failure).
const DB_AVAILABLE = await isDbReachable();

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const team = randomUUID(),
  project = randomUUID();
const reader = randomUUID(),
  other = randomUUID();
const users = [reader, other];
const actor = (userId: string): AuthContext => ({
  userId,
  userRole: "user",
  teamId: team,
  teamRole: "member",
  email: `${userId}@test.local`,
  name: "Sidebar feed",
  sessionToken: "test",
  teamName: "Sidebar feed",
});
const sidebarOf = async (userId: string) => {
  const { agents, groups, direct } = await listChatSidebar(pool, actor(userId));
  return [...agents, ...groups, ...direct];
};

async function agentChat(kind: "agent" | "thread", createdBy: string, parent?: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    "INSERT INTO tasks(id,kind,title,project_id,team_id,created_by,parent_task_id) VALUES($1,$2,'Feed chat',$3,$4,$5,$6)",
    [id, kind, kind === "thread" ? project : null, team, createdBy, parent ?? null],
  );
  return id;
}
async function session(task: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    "INSERT INTO agent_sessions(id,task_id,cwd_path,status,provider) VALUES($1,$2,'/tmp/feed','running','claude')",
    [id, task],
  );
  return id;
}
/** One session row; `ago` seconds in the past. */
async function say(sessionId: string, seq: number, type: string, text: string, ago: number, role = "assistant") {
  await pool.query(
    "INSERT INTO agent_messages(id,session_id,seq,role,message_type,content,created_at) VALUES($1,$2,$3,$4,$5,$6,now()-($7||' seconds')::interval)",
    [randomUUID(), sessionId, seq, role, type, JSON.stringify({ type, text }), ago],
  );
}

describe.skipIf(!DB_AVAILABLE)("sidebar-feed (real PostgreSQL)", () => {
  beforeAll(async () => {
    await pool.query(
      "INSERT INTO teams(id,name,slug,feature_flags) VALUES($1::uuid,'Feed',$1::text,'{\"chat_v1\":true}')",
      [team],
    );
    for (const id of users) {
      await pool.query("INSERT INTO users(id,email,name,team_id) VALUES($1,$2,'Feed person',$3)", [
        id,
        `${id}@test.local`,
        team,
      ]);
      await pool.query("INSERT INTO memberships(team_id,user_id,role) VALUES($1,$2,'member')", [team, id]);
    }
    await pool.query(
      "INSERT INTO projects(id,team_id,name,slug,created_by) VALUES($1::uuid,$2,'Feed project',$1::text,$3)",
      [project, team, reader],
    );
  });
  afterAll(async () => {
    await pool.query("DELETE FROM tasks WHERE team_id=$1", [team]);
    await pool.query("DELETE FROM projects WHERE id=$1", [project]);
    await pool.query("DELETE FROM memberships WHERE team_id=$1", [team]);
    await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [users]);
    await pool.query("DELETE FROM teams WHERE id=$1", [team]);
    await pool.end();
  });

  test("a chat whose newest rows are not readable still previews its last readable reply", async () => {
    const chat = await agentChat("agent", reader);
    const s = await session(chat);
    await say(s, 1, "message", "The older answer", 300);
    await say(s, 2, "message", "The newest answer", 200);
    await say(s, 3, "message", "   \n\t ", 100); // blank text
    await say(s, 4, "tool_use", "ls", 50, "tool");
    await say(s, 5, "tool_result", "file.txt", 10, "tool");
    const row = (await sidebarOf(reader)).find((x) => x.id === chat);
    expect(row?.preview).toEqual({ author_name: "claude", text: "The newest answer" });
  });

  test("a thread with people lines and an agent chat each preview their newest line across both sources", async () => {
    const group = (
      await pool.query(
        "INSERT INTO tasks(kind,title,team_id,created_by) VALUES('group_chat','Feed group',$1,$2) RETURNING id",
        [team, reader],
      )
    ).rows[0].id;
    await pool.query("INSERT INTO task_members(task_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')", [
      group,
      reader,
      other,
    ]);
    const root = (
      await pool.query(
        "INSERT INTO chat_messages(task_id,author_user_id,kind,body) VALUES($1,$2,'message','Start') RETURNING id",
        [group, other],
      )
    ).rows[0].id;
    const thread = (
      await pool.query(
        "INSERT INTO tasks(kind,project_id,team_id,created_by,parent_task_id,root_message_id,title) VALUES('thread',$1,$2,$3,$4,$5,'Mixed thread') RETURNING id",
        [project, team, reader, group, root],
      )
    ).rows[0].id;
    await pool.query(
      "INSERT INTO task_notification_followers(user_id,task_id,following,source) VALUES($1,$2,true,'explicit')",
      [reader, thread],
    );
    const s = await session(thread);
    await say(s, 1, "message", "Agent says first", 400);
    await pool.query(
      "INSERT INTO chat_messages(task_id,author_user_id,kind,body,created_at) VALUES($1,$2,'message','Person says second',now()-interval '300 seconds')",
      [thread, other],
    );
    await say(s, 2, "tool_result", "noise", 5, "tool");
    const rowOf = async () => (await sidebarOf(reader)).find((x) => x.id === thread);
    expect((await rowOf())?.preview).toEqual({ author_name: "Feed person", text: "Person says second" });
    // A people line is stamped on insert, so a reply dated ahead of it is the newer one.
    await say(s, 3, "message", "Agent says last", -3600);
    expect((await rowOf())?.preview).toEqual({ author_name: "claude", text: "Agent says last" });
    // An archived session no longer speaks for the thread.
    await pool.query("UPDATE agent_sessions SET status='archived' WHERE id=$1", [s]);
    expect((await rowOf())?.preview).toEqual({ author_name: "Feed person", text: "Person says second" });
  });

  test("a pinned chat the reader can no longer open never appears, and a pin on one they can still does", async () => {
    const hidden = randomUUID();
    await pool.query(
      "INSERT INTO projects(id,team_id,name,slug,created_by,visibility) VALUES($1::uuid,$2,'Closed',$1::text,$3,'private')",
      [hidden, team, other],
    );
    try {
      const closed = randomUUID();
      await pool.query(
        "INSERT INTO tasks(id,kind,title,project_id,team_id,created_by) VALUES($1,'agent','Closed chat',$2,$3,$4)",
        [closed, hidden, team, other],
      );
      const open = await agentChat("agent", other);
      await pool.query("UPDATE tasks SET project_id=$2 WHERE id=$1", [open, project]);
      await pool.query("INSERT INTO chat_pins(user_id,task_id) VALUES($1,$2),($1,$3)", [reader, closed, open]);
      const ids = (await sidebarOf(reader)).map((x) => x.id);
      expect(ids).not.toContain(closed);
      expect(ids).toContain(open);
    } finally {
      await pool.query("DELETE FROM tasks WHERE project_id=$1", [hidden]);
      await pool.query("DELETE FROM projects WHERE id=$1", [hidden]);
    }
  });

  test("every scope branch has a candidate branch that returns every chat the scope admits", async () => {
    // One chat per way into the sidebar: a group, a followed thread, an agent chat made by, assigned to and followed by the reader.
    const group = (
      await pool.query(
        "INSERT INTO tasks(kind,title,team_id,created_by) VALUES('group_chat','Branch group',$1,$2) RETURNING id",
        [team, other],
      )
    ).rows[0].id;
    await pool.query("INSERT INTO task_members(task_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')", [
      group,
      other,
      reader,
    ]);
    const root = (
      await pool.query(
        "INSERT INTO chat_messages(task_id,author_user_id,kind,body) VALUES($1,$2,'message','Start') RETURNING id",
        [group, other],
      )
    ).rows[0].id;
    const thread = (
      await pool.query(
        "INSERT INTO tasks(kind,project_id,team_id,created_by,parent_task_id,root_message_id,title) VALUES('thread',$1,$2,$3,$4,$5,'Branch thread') RETURNING id",
        [project, team, other, group, root],
      )
    ).rows[0].id;
    const made = await agentChat("agent", reader);
    const assigned = await agentChat("agent", other);
    await pool.query("UPDATE tasks SET assigned_to=$2 WHERE id=$1", [assigned, reader]);
    const followed = await agentChat("agent", other);
    for (const id of [thread, followed])
      await pool.query(
        "INSERT INTO task_notification_followers(user_id,task_id,following,source) VALUES($1,$2,true,'explicit')",
        [reader, id],
      );
    const fixtures = [group, thread, made, assigned, followed];
    for (const branch of SIDEBAR_SCOPE_BRANCHES) {
      const admitted = (
        await pool.query(
          "SELECT t.id FROM tasks t WHERE t.team_id=$2 AND t.archived_at IS NULL AND " + branch.scope("t", "$1"),
          [reader, team],
        )
      ).rows.map((row) => row.id);
      const found = (await pool.query(branch.candidates("$1"), [reader])).rows.map((row) => row.id);
      expect(admitted.length).toBeGreaterThan(0);
      expect(admitted.some((id) => fixtures.includes(id))).toBe(true);
      for (const id of admitted) expect(found).toContain(id);
    }
    const all = (await pool.query(chatSidebarCandidatesSql("$1"), [reader])).rows.map((row) => row.id);
    for (const id of fixtures) expect(all).toContain(id);
  });

  test("agent chats assigned to the reader are listed", async () => {
    const chat = await agentChat("agent", other);
    await pool.query("UPDATE tasks SET project_id=$2,assigned_to=$3 WHERE id=$1", [chat, project, reader]);
    expect((await sidebarOf(reader)).map((x) => x.id)).toContain(chat);
  });

  test("the unread count stops at ten for an agent chat and for a thread's two sources together", async () => {
    const chat = await agentChat("agent", reader);
    const s = await session(chat);
    for (let i = 1; i <= 15; i++) await say(s, i, "message", `Reply ${i}`, 1000 - i);
    await pool.query(
      "INSERT INTO chat_read_receipts(user_id,task_id,last_read_activity_at,viewed_at) VALUES($1,$2,now()-interval '2000 seconds',now())",
      [reader, chat],
    );
    await pool.query("UPDATE tasks SET last_activity_at=now() WHERE id=$1", [chat]);
    expect((await sidebarOf(reader)).find((x) => x.id === chat)?.unread_count).toBe(10);
    // Fewer than the cap still counts exactly.
    await pool.query(
      "UPDATE chat_read_receipts SET last_read_activity_at=(SELECT created_at FROM agent_messages WHERE session_id=$2 AND seq=8) WHERE task_id=$1",
      [chat, s],
    );
    expect((await sidebarOf(reader)).find((x) => x.id === chat)?.unread_count).toBe(7);

    const group = (
      await pool.query(
        "INSERT INTO tasks(kind,title,team_id,created_by) VALUES('group_chat','Cap group',$1,$2) RETURNING id",
        [team, reader],
      )
    ).rows[0].id;
    await pool.query("INSERT INTO task_members(task_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')", [
      group,
      reader,
      other,
    ]);
    const root = (
      await pool.query(
        "INSERT INTO chat_messages(task_id,author_user_id,kind,body) VALUES($1,$2,'message','Start') RETURNING id",
        [group, other],
      )
    ).rows[0].id;
    const thread = (
      await pool.query(
        "INSERT INTO tasks(kind,project_id,team_id,created_by,parent_task_id,root_message_id,title) VALUES('thread',$1,$2,$3,$4,$5,'Cap thread') RETURNING id",
        [project, team, reader, group, root],
      )
    ).rows[0].id;
    await pool.query(
      "INSERT INTO task_notification_followers(user_id,task_id,following,source) VALUES($1,$2,true,'explicit')",
      [reader, thread],
    );
    const ts = await session(thread);
    for (let i = 1; i <= 8; i++) {
      await say(ts, i, "message", `Agent ${i}`, 900 - i);
      await pool.query(
        "INSERT INTO chat_messages(task_id,author_user_id,kind,body,created_at) VALUES($1,$2,'message',$3,now()-($4||' seconds')::interval)",
        [thread, other, `Person ${i}`, 800 - i],
      );
    }
    await pool.query(
      "INSERT INTO chat_read_receipts(user_id,task_id,last_read_activity_at,viewed_at) VALUES($1,$2,now()-interval '2000 seconds',now())",
      [reader, thread],
    );
    await pool.query("UPDATE tasks SET last_activity_at=now() WHERE id=$1", [thread]);
    expect((await sidebarOf(reader)).find((x) => x.id === thread)?.unread_count).toBe(10);
  });

  test("the preview reads a handful of rows per chat however long the chat is", async () => {
    const chats = 6;
    const replies = 60;
    const ids: string[] = [];
    for (let c = 0; c < chats; c++) {
      const chat = await agentChat("agent", reader);
      const s = await session(chat);
      await pool.query(
        `INSERT INTO agent_messages(id,session_id,seq,role,message_type,content,created_at)
         SELECT gen_random_uuid(),$1,r*3+k,CASE WHEN k=0 THEN 'assistant' ELSE 'tool' END,
                CASE k WHEN 0 THEN 'message' WHEN 1 THEN 'tool_use' ELSE 'tool_result' END,
                jsonb_build_object('type','x','text','reply '||r),now()-interval '1 day'+(r*3+k||' seconds')::interval
           FROM generate_series(1,$2) r, generate_series(0,2) k`,
        [s, replies],
      );
      // The receipt covers the chat, so the unread count never runs: only the preview reads replies.
      await pool.query(
        "INSERT INTO chat_read_receipts(user_id,task_id,last_read_activity_at,viewed_at) VALUES($1,$2,now(),now())",
        [reader, chat],
      );
      ids.push(chat);
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Force index plans so the assertion is about the query's shape, not the stats of a small test table.
      await client.query("SET LOCAL enable_seqscan=off; SET LOCAL enable_bitmapscan=off");
      const plan = (await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${chatSidebarListSql()}`, [reader])).rows[0][
        "QUERY PLAN"
      ][0].Plan;
      let read = 0;
      let previewLoops = 0;
      const walk = (node: Record<string, unknown>) => {
        if (node["Relation Name"] === "agent_messages") {
          const loops = Number(node["Actual Loops"] ?? 1);
          read += (Number(node["Actual Rows"] ?? 0) + Number(node["Rows Removed by Filter"] ?? 0)) * loops;
          previewLoops += loops;
        }
        for (const child of (node.Plans as Record<string, unknown>[] | undefined) ?? []) walk(child);
      };
      walk(plan);
      await client.query("ROLLBACK");
      expect(previewLoops).toBeGreaterThan(0);
      // Without the index walk this is every message of every chat: at least chats * replies * 3.
      expect(read).toBeLessThanOrEqual(ids.length * 4 + previewLoops);
    } finally {
      client.release();
    }
  });
});
