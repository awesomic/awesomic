import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { isDbReachable } from "@/__tests__/setup.ts";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import { answer, createAgentQuestionAnswerRegistry, createQuestion } from "@/agent/questions.ts";
import { createAgentSessionStore } from "@/agent/session.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import {
  requireAgentSessionEditor,
  requireAgentSessionViewer,
  requireTaskEditor,
} from "@/api/middleware/require-owner.ts";
import { listChatQuestions } from "./questions.ts";
import { getChatTimeline } from "./timeline.ts";

// Real rows; skips without a database (REQUIRE_DB=1 turns the skip into a failure).
const DB_AVAILABLE = await isDbReachable();

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
const team = randomUUID(),
  project = randomUUID(),
  group = randomUUID(),
  thread = randomUUID(),
  root = randomUUID(),
  session = randomUUID();
const owner = randomUUID(),
  viewer = randomUUID(),
  outsider = randomUUID();
const users = [owner, viewer, outsider];
const ctx = (userId: string): AuthContext => ({
  userId,
  email: `${userId}@test.local`,
  name: "Person",
  userRole: userId === outsider ? "admin" : "user",
  sessionToken: "test",
  teamId: team,
  teamName: "Timeline",
  teamRole: userId === owner ? "owner" : "member",
});

describe.skipIf(!DB_AVAILABLE)("timeline (real PostgreSQL)", () => {
  beforeAll(async () => {
    await pool.query("INSERT INTO teams(id,name,slug)VALUES($1::uuid,'Timeline',$1::text)", [team]);
    for (const id of users)
      await pool.query("INSERT INTO users(id,email,team_id,role,name)VALUES($1,$2,$3,$4,'Person')", [
        id,
        `${id}@test.local`,
        team,
        id === outsider ? "admin" : "user",
      ]);
    await pool.query("INSERT INTO memberships(team_id,user_id,role)VALUES($1,$2,'owner'),($1,$3,'member')", [
      team,
      owner,
      viewer,
    ]);
    await pool.query(
      "INSERT INTO projects(id,team_id,created_by,name,slug)VALUES($1::uuid,$2,$3,'Timeline',$1::text)",
      [project, team, owner],
    );
    await pool.query("INSERT INTO project_collaborators(project_id,user_id,role)VALUES($1,$2,'viewer')", [
      project,
      viewer,
    ]);
    await pool.query(
      "INSERT INTO tasks(id,kind,team_id,project_id,created_by,title)VALUES($1,'group_chat',$2,$3,$4,'Group')",
      [group, team, project, owner],
    );
    for (const id of [owner, viewer])
      await pool.query("INSERT INTO task_members(task_id,user_id)VALUES($1,$2)", [group, id]);
    await pool.query("INSERT INTO chat_messages(id,task_id,author_user_id,body)VALUES($1,$2,$3,'Pinned root')", [
      root,
      group,
      owner,
    ]);
    await pool.query(
      "INSERT INTO tasks(id,kind,team_id,project_id,created_by,title,parent_task_id,root_message_id)VALUES($1,'thread',$2,$3,$4,'Thread',$5,$6)",
      [thread, team, project, owner, group, root],
    );
    await pool.query(
      "INSERT INTO agent_sessions(id,task_id,cwd_path,status,provider)VALUES($1,$2,'/tmp/timeline','idle','codex')",
      [session, thread],
    );
  });
  afterAll(async () => {
    await pool.query("DELETE FROM tasks WHERE team_id=$1", [team]);
    await pool.query("DELETE FROM projects WHERE id=$1", [project]);
    await pool.query("DELETE FROM teams WHERE id=$1", [team]);
    await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [users]);
    await pool.end();
  });
  test("mixed timeline pages preserve colliding IDs, microseconds, public metadata and pinned root", async () => {
    const same = randomUUID(),
      tool = randomUUID(),
      later = randomUUID();
    await pool.query(
      "INSERT INTO chat_messages(id,task_id,author_user_id,body,created_at)VALUES($1,$2,$3,'Human reply','2026-10-28 10:00:00.123456+00'),($4,$2,$3,'Later','2026-10-28 10:00:00.124+00')",
      [same, thread, owner, later],
    );
    await pool.query(
      "INSERT INTO agent_messages(id,session_id,seq,role,message_type,content,created_at)VALUES($1,$2,1,'user','message',$3,'2026-10-28 10:00:00.123+00'),($4,$2,2,'assistant','tool_use',$5,'2026-10-28 10:00:00.123456+00')",
      [
        same,
        session,
        JSON.stringify({ type: "message", role: "user", text: "Run it" }),
        tool,
        JSON.stringify({ type: "tool_use", toolName: "Read", toolUseId: "read-1", input: { path: "README.md" } }),
      ],
    );
    await pool.query(
      "UPDATE chat_messages SET created_at=CASE WHEN id=$1 THEN '2026-10-28 10:00:00.123+00'::timestamptz ELSE '2026-10-28 10:00:00.124+00'::timestamptz END WHERE task_id=$2",
      [same, thread],
    );
    const all = await getChatTimeline(pool, ctx(viewer), thread, { limit: 10 });
    expect(all.root?.body).toBe("Pinned root");
    expect(all.items).toHaveLength(4);
    expect(all.items.filter((m) => m.id === same).map((m) => m.key)).toEqual([`agent:${same}`, `chat:${same}`]);
    expect(all.items.find((m) => m.key === `agent:${same}`)?.author).toMatchObject({ kind: "person", id: owner });
    expect(all.items.find((m) => m.id === tool)?.agent_event?.content).toMatchObject({
      type: "tool_use",
      toolName: "Read",
    });
    expect(all.items.at(-1)?.id).toBe(later);
    let before: string | undefined;
    const paged: string[] = [];
    do {
      const page = await getChatTimeline(pool, ctx(owner), thread, { limit: 1, before });
      expect(page.root?.id).toBe(root);
      paged.unshift(...page.items.map((m) => m.key));
      before = page.next_cursor ?? undefined;
    } while (before);
    expect(paged).toEqual(all.items.map((m) => m.key));
    expect(new Set(paged).size).toBe(4);
    await expect(getChatTimeline(pool, ctx(owner), thread, { before: "bad" })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
  });
  test("a thread pinned to a reply keeps the reply's quote of its original", async () => {
    const original = randomUUID(),
      reply = randomUUID(),
      quoted = randomUUID();
    await pool.query(
      "INSERT INTO chat_messages(id,task_id,author_user_id,body,reply_to_message_id)VALUES($1,$2,$3,'The   original',NULL),($4,$2,$5,'Agent, look at this',$1)",
      [original, group, owner, reply, viewer],
    );
    await pool.query(
      "INSERT INTO tasks(id,kind,team_id,project_id,created_by,title,parent_task_id,root_message_id)VALUES($1,'thread',$2,$3,$4,'Quoted',$5,$6)",
      [quoted, team, project, viewer, group, reply],
    );
    const expected = { id: original, author_name: "Person", excerpt: "The original", deleted: false, edited_at: null };
    // An empty thread reads its root on its own; one with messages reads it with the first batch.
    expect((await getChatTimeline(pool, ctx(viewer), quoted)).root?.reply_to).toEqual(expected);
    await pool.query("INSERT INTO chat_messages(task_id,author_user_id,body)VALUES($1,$2,'In the thread')", [
      quoted,
      viewer,
    ]);
    expect((await getChatTimeline(pool, ctx(viewer), quoted)).root?.reply_to).toEqual(expected);
  });
  test("thread visibility requires group membership even for admins; viewers cannot edit sessions", async () => {
    await expect(getChatTimeline(pool, ctx(outsider), thread)).rejects.toMatchObject({
      code: "NOT_A_MEMBER",
      statusCode: 403,
    });
    await requireAgentSessionViewer(pool, session, ctx(viewer));
    await expect(requireTaskEditor(pool, thread, ctx(viewer))).rejects.toMatchObject({
      code: "VIEW_ONLY",
      statusCode: 403,
    });
    await expect(requireAgentSessionEditor(pool, session, ctx(viewer))).rejects.toMatchObject({
      code: "VIEW_ONLY",
      statusCode: 403,
    });
    await requireAgentSessionEditor(pool, session, ctx(owner));
  });
  test("pending questions have stable n/of and exclude answered cards", async () => {
    const first = randomUUID(),
      second = randomUUID();
    await pool.query(
      "INSERT INTO pending_agent_questions(id,session_id,task_id,header,question,options,multi_select,status,created_at)VALUES($1,$3,$4,'One','First?','[]',false,'pending','2026-10-28 09:00:00+00'),($2,$3,$4,'Two','Second?','[]',true,'pending','2026-10-28 09:00:01+00')",
      [first, second, session, thread],
    );
    expect(await listChatQuestions(pool, ctx(viewer), thread)).toMatchObject([
      { id: first, n: 1, of: 2, multi_select: false },
      { id: second, n: 2, of: 2, multi_select: true },
    ]);
    await pool.query("UPDATE pending_agent_questions SET status='answered',answered_by=$2 WHERE id=$1", [first, owner]);
    expect(await listChatQuestions(pool, ctx(owner), thread)).toMatchObject([{ id: second, n: 1, of: 1 }]);
    await expect(listChatQuestions(pool, ctx(outsider), thread)).rejects.toMatchObject({ code: "NOT_A_MEMBER" });
  });

  test("atomic question answer records its first signed-in author and replays preserve the winner", async () => {
    const runtime = {
      pool,
      store: createAgentSessionStore(pool),
      bus: { publish: () => undefined } as unknown as ChatEventBus,
      answerRegistry: createAgentQuestionAnswerRegistry(),
      publicAppUrl: "https://studio.test",
    };
    const question = await createQuestion(runtime, {
      sessionId: session,
      taskId: thread,
      header: "Choose",
      question: "Which one?",
      options: [
        { id: "a", label: "A", description: "First" },
        { id: "b", label: "B", description: "Second" },
      ],
    });
    const results = await Promise.all([
      answer(runtime, {
        sessionId: session,
        questionId: question.id,
        selectedOptionIds: ["a"],
        author: { email: `${owner}@test.local`, id: owner, name: "Owner", avatarUrl: null },
      }),
      answer(runtime, {
        sessionId: session,
        questionId: question.id,
        selectedOptionIds: ["b"],
        author: { email: `${viewer}@test.local`, id: viewer, name: "Viewer", avatarUrl: null },
      }),
    ]);
    const winner = results.find((r) => !r.alreadyAnswered);
    if (!winner) throw new Error("No atomic answer winner");
    const row = (
      await pool.query("SELECT answered_by,selected_option_ids FROM pending_agent_questions WHERE id=$1", [question.id])
    ).rows[0];
    expect(row.answered_by).toBe(winner.answer.selectedOptionIds[0] === "a" ? owner : viewer);
    expect(results.filter((r) => !r.alreadyAnswered)).toHaveLength(1);
    const replay = await answer(runtime, {
      sessionId: session,
      questionId: question.id,
      selectedOptionIds: ["a"],
      author: { email: `${outsider}@test.local`, id: outsider, name: "Other", avatarUrl: null },
    });
    expect(replay.question.answeredBy).toBe(row.answered_by);
    expect(
      (await pool.query("SELECT answered_by FROM pending_agent_questions WHERE id=$1", [question.id])).rows[0]
        .answered_by,
    ).toBe(row.answered_by);
  });

  test("timeline refills past malformed rows and excludes nested provider messages", async () => {
    const chat = randomUUID(),
      run = randomUUID();
    await pool.query(
      "INSERT INTO tasks(id,kind,team_id,project_id,created_by,title)VALUES($1,'agent',$2,$3,$4,'Filtered')",
      [chat, team, project, owner],
    );
    await pool.query(
      "INSERT INTO agent_sessions(id,task_id,cwd_path,status,provider)VALUES($1,$2,'/tmp/timeline','idle','codex')",
      [run, chat],
    );
    const valid: string[] = [];
    for (let seq = 1; seq <= 65; seq++) {
      const id = randomUUID();
      const isValid = seq === 1 || seq === 64 || seq === 65;
      if (isValid) valid.push(id);
      await pool.query(
        "INSERT INTO agent_messages(id,session_id,seq,role,message_type,content,created_at)VALUES($1,$2,$3,'assistant','message',$4,'2026-10-28 12:00:00+00'::timestamptz+$3::bigint*interval '1 second')",
        [
          id,
          run,
          seq,
          JSON.stringify(
            isValid
              ? { type: "message", role: "assistant", text: `Visible ${seq}` }
              : { type: "message", role: "assistant" },
          ),
        ],
      );
    }
    await pool.query(
      "INSERT INTO agent_messages(id,session_id,seq,role,message_type,content,subagent_id)VALUES($1,$2,66,'assistant','message',$3,'nested-worker')",
      [randomUUID(), run, JSON.stringify({ type: "message", role: "assistant", text: "Nested hidden" })],
    );
    const newest = await getChatTimeline(pool, ctx(owner), chat, { limit: 2 });
    expect(newest.items.map((m) => m.id)).toEqual(valid.slice(1));
    expect(newest.next_cursor).not.toBeNull();
    const older = await getChatTimeline(pool, ctx(owner), chat, { limit: 2, before: newest.next_cursor ?? undefined });
    expect(older.items.map((m) => m.id)).toEqual(valid.slice(0, 1));
    expect(older.next_cursor).toBeNull();
  });
});
