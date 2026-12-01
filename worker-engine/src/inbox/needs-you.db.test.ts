import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { sendChatMessage } from "@/chat/messages.ts";
import { countNeedsYouZones, listNeedsYou, needsYouTotal } from "./needs-you.ts";

const countNeedsYou = async (pool: PgPool, userId: string) => needsYouTotal(await countNeedsYouZones(pool, userId));

// Real rows; skips without a database (REQUIRE_DB=1 turns the skip into a failure).
const DB_AVAILABLE = await isDbReachable();

let pool: PgPool;
const team = randomUUID(),
  project = randomUUID(),
  me = randomUUID(),
  peer = randomUUID(),
  group = randomUUID(),
  dm = randomUUID(),
  assigned = randomUUID();

describe.skipIf(!DB_AVAILABLE)("needs-you (real PostgreSQL)", () => {
  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query("INSERT INTO teams(id,name,slug) VALUES($1::uuid,'Needs you',$1::text)", [team]);
    for (const id of [me, peer]) {
      await pool.query(
        "INSERT INTO users(id,email,name,team_id) VALUES($1::uuid,$1::text||'@needs.test','Person',$2)",
        [id, team],
      );
      await pool.query("INSERT INTO memberships(team_id,user_id,role) VALUES($1,$2,'member')", [team, id]);
    }
    await pool.query("INSERT INTO projects(id,team_id,name,slug,created_by) VALUES($1::uuid,$2,'Needs',$1::text,$3)", [
      project,
      team,
      me,
    ]);
    for (const [id, kind] of [
      [group, "group_chat"],
      [dm, "dm"],
      [assigned, "agent"],
    ]) {
      await pool.query(
        "INSERT INTO tasks(id,team_id,project_id,kind,title,created_by,assigned_to,dm_key) VALUES($1,$2,$3,$4,'Needs',$5,$6,$7)",
        [
          id,
          team,
          kind === "dm" ? null : project,
          kind,
          peer,
          id === assigned ? me : null,
          kind === "dm" ? [me, peer].sort().join(":") : null,
        ],
      );
      if (kind !== "agent")
        for (const uid of [me, peer])
          await pool.query("INSERT INTO task_members(task_id,user_id) VALUES($1,$2)", [id, uid]);
    }
  });
  afterAll(async () => {
    await pool.query("DELETE FROM tasks WHERE id=ANY($1::uuid[])", [[group, dm, assigned]]);
    await pool.query("DELETE FROM projects WHERE id=$1", [project]);
    await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [[me, peer]]);
    await pool.query("DELETE FROM teams WHERE id=$1", [team]);
  });
  test("mentions group, ignored self/deleted, mute retained, receipts clear DM and assigned", async () => {
    for (const [body, author, deleted] of [
      ["First", peer, false],
      ["Latest", peer, false],
      ["Self", me, false],
      ["Deleted", peer, true],
    ] as const)
      await pool.query(
        "INSERT INTO chat_messages(id,task_id,author_user_id,kind,body,mentioned_user_ids,deleted_at) VALUES($1,$2,$3,'message',$4,ARRAY[$5]::uuid[],CASE WHEN $6 THEN now() END)",
        [randomUUID(), group, author, body, me, deleted],
      );
    await pool.query("INSERT INTO chat_notification_prefs(user_id,chat_id,level) VALUES($1,$2,'off')", [me, group]);
    await pool.query(
      "INSERT INTO chat_messages(id,task_id,author_user_id,kind,body,mentioned_user_ids) VALUES($1,$2,$3,'message','DM mentioning you',ARRAY[$4]::uuid[])",
      [randomUUID(), dm, peer, me],
    );
    const result = await listNeedsYou(pool, me, null);
    expect(result.rows.filter((r) => r.chat.id === dm)).toHaveLength(1);
    expect(result.rows.find((r) => r.chat.id === dm)?.count).toBe(1);
    expect(result.needs_you).toBe(4);
    // The agent chat assigned to me is Tasks; the group's two mentions and the DM are Messages.
    expect(result.by_zone).toEqual({ tasks: 1, messages: 3, messages_dot: 0 });
    expect(result.rows.find((r) => r.type === "mention")?.count).toBe(2);
    expect(result.rows.find((r) => r.type === "dm")).toBeDefined();
    expect(result.rows.find((r) => r.type === "assigned")).toBeDefined();
    // The raw inserts above skip the send path, which marks a sender's own chat read; record
    // that receipt for the author so only what is really new for them (my DM mention) counts.
    for (const id of [group, assigned])
      await pool.query(
        "INSERT INTO chat_read_receipts(user_id,task_id,last_read_activity_at,viewed_at) VALUES($1,$2,now(),clock_timestamp())",
        [peer, id],
      );
    expect(await countNeedsYou(pool, peer)).toBe(1);
    const session = randomUUID(),
      first = randomUUID(),
      second = randomUUID();
    await pool.query("INSERT INTO agent_sessions(id,task_id,cwd_path,status) VALUES($1,$2,'/tmp/needs','running')", [
      session,
      assigned,
    ]);
    await pool.query(
      "INSERT INTO chat_run_summaries(task_id,agent_provider,status,turn_author_id,pending_question_ids) VALUES($1,'claude','needs_input',$2,ARRAY[$3]::uuid[])",
      [assigned, me, first],
    );
    for (const id of [first, second])
      await pool.query(
        "INSERT INTO pending_agent_questions(id,session_id,task_id,header,question) VALUES($1,$2,$3,'Question','Which?')",
        [id, session, assigned],
      );
    expect((await listNeedsYou(pool, me, null)).rows.find((r) => r.type === "question")?.count).toBe(2);
    await pool.query("DELETE FROM chat_run_summaries WHERE task_id=$1", [assigned]);
    await pool.query("UPDATE tasks SET created_by=$2 WHERE id=$1", [assigned, me]);
    expect((await listNeedsYou(pool, me, null)).rows.find((r) => r.type === "question")?.count).toBe(2);
    await pool.query("UPDATE tasks SET created_by=$2 WHERE id=$1", [assigned, peer]);
    await pool.query(
      "INSERT INTO chat_run_summaries(task_id,agent_provider,status,turn_author_id,pending_question_ids) VALUES($1,'claude','needs_input',$2,ARRAY[$3]::uuid[])",
      [assigned, me, first],
    );
    // The badge is the rows shown: the assigned chat's two questions outrank its assignment (one row,
    // count 2), plus the group's two mentions and the DM.
    expect(await countNeedsYou(pool, me)).toBe(5);
    await pool.query("UPDATE pending_agent_questions SET status='answered',answered_at=now() WHERE session_id=$1", [
      session,
    ]);
    expect(await countNeedsYou(pool, me)).toBe(4);
    for (const id of [group, dm, assigned])
      await pool.query(
        "INSERT INTO chat_read_receipts(user_id,task_id,last_read_activity_at,viewed_at) VALUES($1,$2,now(),clock_timestamp())",
        [me, id],
      );
    expect(await countNeedsYou(pool, me)).toBe(0);
    await pool.query("DELETE FROM chat_read_receipts WHERE user_id=$1", [me]);
    await pool.query("UPDATE task_members SET left_at=now() WHERE task_id=$1 AND user_id=$2", [group, me]);
    expect((await listNeedsYou(pool, me, null)).rows.some((r) => r.chat.id === group)).toBe(false);
    await pool.query("UPDATE task_members SET left_at=NULL WHERE task_id=$1 AND user_id=$2", [group, me]);
    await sendChatMessage(
      pool,
      { userId: me, userRole: "user", teamId: team, teamRole: "member" } as AuthContext,
      group,
      { id: randomUUID(), body: "My later response" },
    );
    expect((await listNeedsYou(pool, me, null)).rows.some((r) => r.chat.id === group)).toBe(false);
  });

  test("an old unread chat shows once as unread, a more specific reason wins, and reading clears it", async () => {
    const old = randomUUID();
    try {
      await pool.query(
        "INSERT INTO tasks(id,team_id,project_id,kind,title,created_by,last_activity_at) VALUES($1,$2,$3,'agent','Old',$4,now()-interval '400 days')",
        [old, team, project, me],
      );
      const rows = (await listNeedsYou(pool, me, null)).rows.filter((r) => r.chat.id === old);
      expect(rows.map((r) => r.type)).toEqual(["unread"]);
      // The assigned chat is unread too, but shows once, under its more specific reason.
      const assignedRows = (await listNeedsYou(pool, me, null)).rows.filter((r) => r.chat.id === assigned);
      expect(assignedRows.map((r) => r.type)).toEqual(["assigned"]);
      await pool.query(
        "INSERT INTO chat_read_receipts(user_id,task_id,last_read_activity_at,viewed_at) VALUES($1,$2,now(),now())",
        [me, old],
      );
      expect((await listNeedsYou(pool, me, null)).rows.some((r) => r.chat.id === old)).toBe(false);
    } finally {
      await pool.query("DELETE FROM chat_read_receipts WHERE task_id=$1", [old]);
      await pool.query("DELETE FROM tasks WHERE id=$1", [old]);
    }
  });

  test("zones add up to the badge: agent chats are Tasks, a plain unread group is a dot, a mention a number", async () => {
    const reader = await freshReader();
    try {
      const agent = await reader.chat("agent", reader.id);
      const quiet = await reader.chat("group_chat", peer, [reader.id, peer]);
      const loud = await reader.chat("group_chat", peer, [reader.id, peer]);
      await pool.query(
        "INSERT INTO chat_messages(id,task_id,author_user_id,kind,body) VALUES($1,$2,$3,'message','Plain update')",
        [randomUUID(), quiet, peer],
      );
      await pool.query(
        "INSERT INTO chat_messages(id,task_id,author_user_id,kind,body,mentioned_user_ids) VALUES($1,$2,$3,'message','Ping',ARRAY[$4]::uuid[])",
        [randomUUID(), loud, peer, reader.id],
      );
      const zones = await countNeedsYouZones(pool, reader.id);
      expect(zones).toEqual({ tasks: 1, messages: 1, messages_dot: 1 });
      expect(await countNeedsYou(pool, reader.id)).toBe(3);
      // Reading the agent chat only moves Tasks.
      await reader.read(agent);
      expect(await countNeedsYouZones(pool, reader.id)).toEqual({ tasks: 0, messages: 1, messages_dot: 1 });
    } finally {
      await reader.dispose();
    }
  });

  /** A reader with their own project, so each test counts only the chats it makes. */
  async function freshReader() {
    const id = randomUUID(),
      projectId = randomUUID();
    await pool.query("INSERT INTO users(id,email,name,team_id) VALUES($1::uuid,$1::text||'@needs.test','Reader',$2)", [
      id,
      team,
    ]);
    await pool.query("INSERT INTO memberships(team_id,user_id,role) VALUES($1,$2,'member')", [team, id]);
    await pool.query("INSERT INTO projects(id,team_id,name,slug,created_by) VALUES($1::uuid,$2,'Reader',$1::text,$3)", [
      projectId,
      team,
      id,
    ]);
    const chat = async (kind: "agent" | "group_chat", createdBy: string, members: string[] = []) => {
      const chatId = randomUUID();
      await pool.query(
        "INSERT INTO tasks(id,team_id,project_id,kind,title,created_by) VALUES($1,$2,$3,$4,'Reader chat',$5)",
        [chatId, team, projectId, kind, createdBy],
      );
      for (const uid of members)
        await pool.query("INSERT INTO task_members(task_id,user_id) VALUES($1,$2)", [chatId, uid]);
      return chatId;
    };
    const read = (chatId: string) =>
      pool.query(
        "INSERT INTO chat_read_receipts(user_id,task_id,last_read_activity_at,viewed_at) VALUES($1,$2,now(),now()) ON CONFLICT (user_id,task_id) DO UPDATE SET last_read_activity_at=now(),viewed_at=now()",
        [id, chatId],
      );
    const rowsFor = async (chatId: string) =>
      (await listNeedsYou(pool, id, null)).rows.filter((r) => r.chat.id === chatId);
    const dispose = async () => {
      await pool.query("DELETE FROM tasks WHERE project_id=$1", [projectId]);
      await pool.query("DELETE FROM projects WHERE id=$1", [projectId]);
      await pool.query("DELETE FROM users WHERE id=$1", [id]);
    };
    return { id, projectId, chat, read, rowsFor, dispose };
  }
  let seq = 0;
  async function agentLine(session: string, role: "user" | "assistant", text: string, authorId?: string) {
    const content = { type: "message", text, ...(authorId ? { author: { id: authorId, name: "Person" } } : {}) };
    return (
      await pool.query<{ created_at: Date }>(
        "INSERT INTO agent_messages(id,session_id,seq,role,message_type,content) VALUES($1,$2,$3,$4,'message',$5) RETURNING created_at",
        [randomUUID(), session, ++seq, role, JSON.stringify(content)],
      )
    ).rows[0]?.created_at as Date;
  }

  test("unread follows the content clock: a rename or session touch after reading does not reopen a chat", async () => {
    const reader = await freshReader();
    try {
      const chatId = await reader.chat("agent", reader.id),
        session = randomUUID();
      await pool.query(
        "INSERT INTO agent_sessions(id,task_id,cwd_path,status,provider) VALUES($1,$2,'/tmp/needs','idle','codex')",
        [session, chatId],
      );
      const repliedAt = await agentLine(session, "assistant", "Draft   ready");
      const [agentRow] = await reader.rowsFor(chatId);
      expect(agentRow?.type).toBe("unread");
      expect(agentRow?.actor).toEqual({ kind: "agent", provider: "codex", model: "" });
      expect(agentRow?.sub).toBe("Draft ready");
      expect(agentRow?.created_at).toBe(repliedAt.toISOString());

      await reader.read(chatId);
      await pool.query("UPDATE tasks SET title='Renamed',last_activity_at=clock_timestamp() WHERE id=$1", [chatId]);
      await pool.query("UPDATE agent_sessions SET updated_at=clock_timestamp() WHERE id=$1", [session]);
      const touched = await pool.query<{ ahead: boolean }>(
        "SELECT t.last_activity_at>r.last_read_activity_at AS ahead FROM tasks t JOIN chat_read_receipts r ON r.task_id=t.id AND r.user_id=$2 WHERE t.id=$1",
        [chatId, reader.id],
      );
      expect(touched.rows[0]?.ahead).toBe(true);
      expect(await reader.rowsFor(chatId)).toEqual([]);

      await agentLine(session, "user", "One more pass", me);
      await pool.query("UPDATE tasks SET last_activity_at=clock_timestamp() WHERE id=$1", [chatId]);
      const [personRow] = await reader.rowsFor(chatId);
      expect(personRow?.actor).toEqual({ kind: "person", id: me, name: "Person", avatar_url: null });
      expect(personRow?.sub).toBe("One more pass");
      expect(await countNeedsYou(pool, reader.id)).toBe(1);
    } finally {
      await reader.dispose();
    }
  });

  test("muted and unfollowed chats stay out of plain unread; a quiet agent chat speaks as its agent", async () => {
    const reader = await freshReader();
    try {
      const [muted, unfollowed, plain] = [
        await reader.chat("agent", reader.id),
        await reader.chat("agent", reader.id),
        await reader.chat("agent", reader.id),
      ];
      await pool.query("INSERT INTO chat_notification_prefs(user_id,chat_id,level) VALUES($1,$2,'off')", [
        reader.id,
        muted,
      ]);
      await pool.query(
        "INSERT INTO task_notification_followers(user_id,task_id,following,source) VALUES($1,$2,false,'explicit')",
        [reader.id, unfollowed],
      );
      const rows = (await listNeedsYou(pool, reader.id, null)).rows;
      expect(rows.map((r) => r.chat.id)).toEqual([plain]);
      expect(rows[0]?.actor).toEqual({ kind: "agent", provider: "agent", model: "" });
      expect(await countNeedsYou(pool, reader.id)).toBe(1);
    } finally {
      await reader.dispose();
    }
  });

  test("a group's unread row names who wrote last, or its creator before anyone has", async () => {
    const reader = await freshReader();
    try {
      const groupId = await reader.chat("group_chat", me, [reader.id, me, peer]);
      const [quiet] = await reader.rowsFor(groupId);
      expect(quiet?.type).toBe("unread");
      expect(quiet?.actor).toEqual({ kind: "person", id: me, name: "Person", avatar_url: null });
      expect(quiet?.sub).toBe("");
      await pool.query("INSERT INTO chat_messages(id,task_id,author_user_id,kind,body) VALUES($1,$2,$3,'message',$4)", [
        randomUUID(),
        groupId,
        peer,
        "Hello team",
      ]);
      const [spoken] = await reader.rowsFor(groupId);
      expect(spoken?.actor).toMatchObject({ kind: "person", id: peer });
      expect(spoken?.sub).toBe("Hello team");
    } finally {
      await reader.dispose();
    }
  });

  test("the badge counts each chat once, at the count of the row it shows", async () => {
    const reader = await freshReader();
    try {
      const groupId = await reader.chat("group_chat", peer, [reader.id, peer]);
      for (const body of ["@Reader one", "@Reader two"])
        await pool.query(
          "INSERT INTO chat_messages(id,task_id,author_user_id,kind,body,mentioned_user_ids) VALUES($1,$2,$3,'message',$4,ARRAY[$5]::uuid[])",
          [randomUUID(), groupId, peer, body, reader.id],
        );
      // Unread and mentioned: one mention row with its two mentions, and nothing more on the badge.
      const result = await listNeedsYou(pool, reader.id, null);
      expect(result.rows.map((r) => [r.type, r.count])).toEqual([["mention", 2]]);
      expect(result.needs_you).toBe(2);
    } finally {
      await reader.dispose();
    }
  });

  /** A thread under `parentId`, opened on a root line `author` wrote there. */
  async function thread(parentId: string, projectId: string, author: string) {
    const root = randomUUID(),
      threadId = randomUUID();
    await pool.query(
      "INSERT INTO chat_messages(id,task_id,author_user_id,kind,body) VALUES($1,$2,$3,'message','Root')",
      [root, parentId, author],
    );
    await pool.query(
      "INSERT INTO tasks(id,team_id,project_id,kind,title,created_by,parent_task_id,root_message_id) VALUES($1,$2,$3,'thread','Thread',$4,$5,$6)",
      [threadId, team, projectId, author, parentId, root],
    );
    return threadId;
  }
  const follow = (userId: string, chatId: string) =>
    pool.query(
      "INSERT INTO task_notification_followers(user_id,task_id,following,source) VALUES($1,$2,true,'explicit') ON CONFLICT (user_id,task_id) DO UPDATE SET following=true",
      [userId, chatId],
    );
  const say = async (chatId: string, author: string | null, body: string) =>
    (
      await pool.query<{ created_at: Date }>(
        "INSERT INTO chat_messages(id,task_id,author_user_id,author_detached_reason,kind,body) VALUES($1,$2,$3,$4,'message',$5) RETURNING created_at",
        [randomUUID(), chatId, author, author ? null : "account_deleted", body],
      )
    ).rows[0]?.created_at as Date;

  test("a teammate's reply in a thread with agent output reopens it; a group rename after reading does not", async () => {
    const reader = await freshReader();
    try {
      const groupId = await reader.chat("group_chat", peer, [reader.id, peer]);
      const threadId = await thread(groupId, reader.projectId, peer);
      await follow(reader.id, threadId);
      const session = randomUUID();
      await pool.query(
        "INSERT INTO agent_sessions(id,task_id,cwd_path,status,provider) VALUES($1,$2,'/tmp/needs','idle','claude')",
        [session, threadId],
      );
      await agentLine(session, "assistant", "Here is the plan");
      await reader.read(threadId);
      expect(await reader.rowsFor(threadId)).toEqual([]);
      const repliedAt = await say(threadId, peer, "Looks good to me");
      const [reply] = await reader.rowsFor(threadId);
      expect(reply?.type).toBe("unread");
      expect(reply?.sub).toBe("Looks good to me");
      expect(reply?.actor).toMatchObject({ kind: "person", id: peer });
      expect(reply?.created_at).toBe(repliedAt.toISOString());

      await say(groupId, peer, "Morning");
      await reader.read(groupId);
      await pool.query("UPDATE tasks SET title='Renamed',last_activity_at=clock_timestamp() WHERE id=$1", [groupId]);
      expect(await reader.rowsFor(groupId)).toEqual([]);
    } finally {
      await reader.dispose();
    }
  });

  test("a line whose author's account is gone reads as a Former member", async () => {
    const reader = await freshReader();
    try {
      const groupId = await reader.chat("group_chat", peer, [reader.id, peer]);
      await say(groupId, null, "Bye all");
      const [row] = await reader.rowsFor(groupId);
      expect(row?.actor).toEqual({ kind: "person", id: "", name: "Former member", avatar_url: null });
      expect(row?.sub).toBe("Bye all");
    } finally {
      await reader.dispose();
    }
  });

  test("an own agent chat whose project the reader can no longer see is not counted", async () => {
    const reader = await freshReader();
    const otherProject = randomUUID();
    try {
      await pool.query(
        "INSERT INTO projects(id,team_id,name,slug,created_by) VALUES($1::uuid,$2,'Someone else',$1::text,$3)",
        [otherProject, team, me],
      );
      const chatId = randomUUID();
      await pool.query(
        "INSERT INTO tasks(id,team_id,project_id,kind,title,created_by) VALUES($1,$2,$3,'agent','Mine',$4)",
        [chatId, team, otherProject, reader.id],
      );
      expect((await reader.rowsFor(chatId)).map((r) => r.type)).toEqual(["unread"]);
      await pool.query("UPDATE projects SET visibility='private' WHERE id=$1", [otherProject]);
      expect((await listNeedsYou(pool, reader.id, null)).rows).toEqual([]);
      expect(await countNeedsYou(pool, reader.id)).toBe(0);
    } finally {
      await pool.query("DELETE FROM tasks WHERE project_id=$1", [otherProject]);
      await pool.query("DELETE FROM projects WHERE id=$1", [otherProject]);
      await reader.dispose();
    }
  });

  test("a followed thread under a group the reader is not in is not counted", async () => {
    const reader = await freshReader();
    try {
      const groupId = await reader.chat("group_chat", peer, [peer]);
      const threadId = await thread(groupId, reader.projectId, peer);
      await follow(reader.id, threadId);
      await say(threadId, peer, "Not for you");
      expect((await listNeedsYou(pool, reader.id, null)).rows).toEqual([]);
      expect(await countNeedsYou(pool, reader.id)).toBe(0);
      // The same thread does count once the reader joins its group.
      await pool.query("INSERT INTO task_members(task_id,user_id) VALUES($1,$2)", [groupId, reader.id]);
      expect((await reader.rowsFor(threadId)).map((r) => r.type)).toEqual(["unread"]);
    } finally {
      await reader.dispose();
    }
  });

  // Registered only when asked for, so a database-backed CI lane never reports it as a skip.
  if (process.env.NEEDS_YOU_PERF === "1")
    test("5,000-chat local fixture stays under 150ms p95", async () => {
      const ids = Array.from({ length: 5000 }, () => randomUUID());
      try {
        await pool.query(
          "INSERT INTO tasks(id,team_id,project_id,kind,title,created_by) SELECT id,$2,$3,'agent','Perf',$4 FROM unnest($1::uuid[]) id",
          [ids, team, project, me],
        );
        // A transcript behind every chat (one session, four readable lines), and half of them read.
        await pool.query(
          "INSERT INTO agent_sessions(id,task_id,cwd_path,status) SELECT gen_random_uuid(),id,'/tmp/perf','idle' FROM unnest($1::uuid[]) id",
          [ids],
        );
        await pool.query(
          `INSERT INTO agent_messages(id,session_id,seq,role,message_type,content)
           SELECT gen_random_uuid(),s.id,n,CASE WHEN n%2=0 THEN 'assistant' ELSE 'user' END,'message',
                  jsonb_build_object('type','message','text','Line '||n)
             FROM agent_sessions s CROSS JOIN generate_series(1,4) n WHERE s.task_id=ANY($1::uuid[])`,
          [ids],
        );
        await pool.query(
          "INSERT INTO chat_read_receipts(user_id,task_id,last_read_activity_at,viewed_at) SELECT $2,id,now(),now() FROM unnest($1::uuid[]) WITH ORDINALITY AS chat(id,n) WHERE n%2=0",
          [ids, me],
        );
        // Fresh statistics, so the plan timed is the one a settled table gets rather than an empty-table guess.
        for (const table of ["tasks", "chat_read_receipts", "agent_sessions", "agent_messages", "chat_messages"])
          await pool.query(`ANALYZE ${table}`);
        const times: number[] = [];
        for (let i = 0; i < 12; i++) {
          const start = performance.now();
          await listNeedsYou(pool, me, null);
          if (i > 1) times.push(performance.now() - start);
        }
        times.sort((a, b) => a - b);
        const p95 = times[Math.ceil(times.length * 0.95) - 1] ?? Infinity;
        console.log(`needs-you 5000 chats p95 ${p95.toFixed(1)}ms`);
        expect(p95).toBeLessThan(150);
      } finally {
        // Sessions, transcript lines and receipts go with their chats (ON DELETE CASCADE).
        await pool.query("DELETE FROM chat_read_receipts WHERE task_id=ANY($1::uuid[])", [ids]);
        await pool.query("DELETE FROM tasks WHERE id=ANY($1::uuid[])", [ids]);
      }
    }, 60000);

  test("group cursor preserves microseconds and tied timestamps without skipped or duplicate chats", async () => {
    const ids = Array.from({ length: 55 }, () => randomUUID());
    try {
      await pool.query(
        "INSERT INTO tasks(id,team_id,project_id,kind,title,created_by,assigned_to) SELECT id,$2,$3,'agent','Paging',$4,$4 FROM unnest($1::uuid[]) id",
        [ids, team, project, me],
      );
      const first = await listNeedsYou(pool, me, null);
      expect(first.rows).toHaveLength(50);
      expect(first.next_cursor).not.toBeNull();
      const second = await listNeedsYou(pool, me, first.next_cursor);
      const all = [...first.rows, ...second.rows];
      expect(new Set(all.map((r) => `${r.type}:${r.chat.id}`)).size).toBe(all.length);
      for (const id of ids) expect(all.some((r) => r.chat.id === id)).toBe(true);
    } finally {
      await pool.query("DELETE FROM tasks WHERE id=ANY($1::uuid[])", [ids]);
    }
  });
});
