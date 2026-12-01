import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { isDbReachable } from "@/__tests__/setup.ts";
import { DEFAULT_MODEL_BY_PROVIDER } from "@/agent/turn-start.ts";
import type { AgentMessageFullInput, SubmitAgentTurnDeps } from "@/api/lib/agent-turn-submit.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { loadThreadPushRecipients } from "@/push/thread-push-recipients.ts";
import { type SubmitChatTurn, startChatTurn } from "./turns.ts";

// Real rows; skips without a database (REQUIRE_DB=1 turns the skip into a failure).
const DB_AVAILABLE = await isDbReachable();

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 6 });
const team = randomUUID(),
  project = randomUUID(),
  group = randomUUID(),
  owner = randomUUID(),
  viewer = randomUUID(),
  editor = randomUUID(),
  outsider = randomUUID();
const actors = [owner, viewer, editor, outsider];
const ctx = (userId: string): AuthContext => ({
  userId,
  email: `${userId}@test.local`,
  name: "Person",
  userRole: "user",
  sessionToken: "test",
  teamId: team,
  teamName: "Turns",
  teamRole: userId === owner ? "owner" : "member",
});
const deps = {
  pool,
  store: {},
  queue: { findAcceptedAgentTurn: async () => null },
  bus: {},
} as unknown as SubmitAgentTurnDeps;

describe.skipIf(!DB_AVAILABLE)("turns (real PostgreSQL)", () => {
  beforeAll(async () => {
    await pool.query("INSERT INTO teams(id,name,slug) VALUES($1::uuid,'Turns',$1::text)", [team]);
    for (const id of actors) {
      await pool.query("INSERT INTO users(id,email,name,team_id) VALUES($1,$2,'Person',$3)", [
        id,
        `${id}@test.local`,
        team,
      ]);
      await pool.query("INSERT INTO memberships(team_id,user_id,role) VALUES($1,$2,$3)", [
        team,
        id,
        id === owner ? "owner" : "member",
      ]);
    }
    await pool.query(
      "INSERT INTO projects(id,team_id,name,slug,created_by,visibility) VALUES($1::uuid,$2,'Project',$1::text,$3,'private')",
      [project, team, owner],
    );
    await pool.query(
      "INSERT INTO project_collaborators(project_id,user_id,role) VALUES($1,$2,'viewer'),($1,$3,'editor')",
      [project, viewer, editor],
    );
    await pool.query(
      "INSERT INTO tasks(id,team_id,project_id,kind,title,created_by) VALUES($1,$2,$3,'group_chat','Group',$4)",
      [group, team, project, owner],
    );
    for (const id of [owner, viewer, editor])
      await pool.query("INSERT INTO task_members(task_id,user_id,role) VALUES($1,$2,$3)", [
        group,
        id,
        id === owner ? "owner" : "member",
      ]);
  });
  afterAll(async () => {
    await pool.query("DELETE FROM tasks WHERE team_id=$1", [team]);
    await pool.query("DELETE FROM projects WHERE id=$1", [project]);
    await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [actors]);
    await pool.query("DELETE FROM teams WHERE id=$1", [team]);
    await pool.end();
  });
  async function message(user: string = owner, chat: string = group) {
    const id = randomUUID();
    await pool.query(
      "INSERT INTO chat_messages(id,task_id,author_user_id,body) VALUES($1,$2,$3,'@agent compare this')",
      [id, chat, user],
    );
    return id;
  }
  const sessionByThread = new Map<string, string>();
  const inputs: AgentMessageFullInput[] = [];
  const submit: SubmitChatTurn = async (received, input) => {
    expect(received).toBe(deps);
    inputs.push(input);
    const replay = sessionByThread.has(input.taskId);
    let sessionId = sessionByThread.get(input.taskId);
    if (!sessionId) {
      sessionId = randomUUID();
      sessionByThread.set(input.taskId, sessionId);
      await pool.query("INSERT INTO agent_sessions(id,task_id,provider,cwd_path) VALUES($1,$2,'claude','/tmp/test')", [
        sessionId,
        input.taskId,
      ]);
    }
    return {
      kind: replay ? "replay" : "accepted",
      replay,
      sessionId,
      messageId: (input.idempotencyKey ?? "").slice(-36),
      queued: true,
    } as Awaited<ReturnType<SubmitChatTurn>>;
  };
  test("parallel requests share one root thread, stable core key, author and explicit following", async () => {
    const root = await message(editor);
    const input = { message_id: root, provider: "claude" as const, model: "claude-sonnet-5-5" };
    const results = await Promise.all([
      startChatTurn(deps, ctx(editor), group, input, submit),
      startChatTurn(deps, ctx(editor), group, input, submit),
    ]);
    expect(results[0]?.thread_id).toBe(results[1]?.thread_id);
    expect((await pool.query("SELECT count(*)::int n FROM tasks WHERE root_message_id=$1", [root])).rows[0].n).toBe(1);
    expect(
      inputs.every(
        (i) => i.idempotencyKey === `chat-root:${root}` && i.author.id === editor && i.ctx.userId === editor,
      ),
    ).toBe(true);
    const thread = results[0]?.thread_id;
    if (!thread) throw new Error("Thread missing");
    expect(
      (
        await pool.query("SELECT source,following FROM task_notification_followers WHERE task_id=$1 AND user_id=$2", [
          thread,
          editor,
        ])
      ).rows[0],
    ).toMatchObject({ source: "explicit", following: true });
    expect(
      (await pool.query("SELECT turn_author_id FROM chat_run_summaries WHERE task_id=$1", [thread])).rows[0]
        .turn_author_id,
    ).toBe(editor);
    const activity = (await pool.query("SELECT last_activity_at FROM tasks WHERE id=$1", [group])).rows[0]
      .last_activity_at;
    const followup = await message(editor, thread);
    await startChatTurn(deps, ctx(editor), thread, { message_id: followup }, submit);
    expect(
      (await pool.query("SELECT last_activity_at FROM tasks WHERE id=$1", [group])).rows[0].last_activity_at,
    ).toEqual(activity);
  });
  test("viewer, nonmember, another authors root and model policy reject before admission", async () => {
    let called = false;
    const never: SubmitChatTurn = async () => {
      called = true;
      throw new Error("should not submit");
    };
    await expect(
      startChatTurn(deps, ctx(viewer), group, { message_id: await message(viewer) }, never),
    ).rejects.toMatchObject({ code: "VIEW_ONLY", statusCode: 403 });
    await expect(startChatTurn(deps, ctx(outsider), group, { message_id: randomUUID() }, never)).rejects.toMatchObject({
      code: "NOT_A_MEMBER",
    });
    await expect(
      startChatTurn(deps, ctx(editor), group, { message_id: await message(owner) }, never),
    ).rejects.toMatchObject({ statusCode: 422 });
    await pool.query("UPDATE memberships SET allowed_agent_models=ARRAY['claude-sonnet-5-5'] WHERE user_id=$1", [
      editor,
    ]);
    await expect(
      startChatTurn(deps, ctx(editor), group, { message_id: await message(editor), model: "claude-opus-5" }, never),
    ).rejects.toMatchObject({ code: "AGENT_NOT_ALLOWED" });
    expect(called).toBe(false);
    await pool.query("UPDATE memberships SET allowed_agent_models=NULL WHERE user_id=$1", [editor]);
  });
  test("a group without a live project asks for one before any permission or admission", async () => {
    const never: SubmitChatTurn = async () => {
      throw new Error("should not submit");
    };
    const projectless = randomUUID();
    const archived = randomUUID();
    const archivedGroup = randomUUID();
    await pool.query(
      "INSERT INTO projects(id,team_id,name,slug,created_by,status) VALUES($1::uuid,$2,'Gone',$1::text,$3,'archived')",
      [archived, team, owner],
    );
    for (const [id, projectId] of [
      [projectless, null],
      [archivedGroup, archived],
    ] as const) {
      await pool.query(
        "INSERT INTO tasks(id,team_id,project_id,kind,title,created_by) VALUES($1,$2,$3,'group_chat','Projectless',$4)",
        [id, team, projectId, owner],
      );
      for (const member of [owner, viewer])
        await pool.query("INSERT INTO task_members(task_id,user_id,role) VALUES($1,$2,$3)", [
          id,
          member,
          member === owner ? "owner" : "member",
        ]);
    }
    try {
      // Even a member who could never edit a project gets the connect prompt, not VIEW_ONLY.
      for (const chat of [projectless, archivedGroup])
        await expect(
          startChatTurn(deps, ctx(viewer), chat, { message_id: await message(viewer, chat) }, never),
        ).rejects.toMatchObject({ code: "PROJECT_REQUIRED", statusCode: 409 });
    } finally {
      await pool.query("DELETE FROM tasks WHERE id=ANY($1::uuid[])", [[projectless, archivedGroup]]);
      await pool.query("DELETE FROM projects WHERE id=$1", [archived]);
    }
  });

  test("actual production submission keeps quota admission and denied roots stay retryable", async () => {
    const root = await message(editor);
    let billed: string | undefined;
    const guarded = {
      ...deps,
      billingService: {
        checkQuota: async (userId: string) => {
          billed = userId;
          return { allowed: false, blockReason: "plan_budget_used", used: 1, teamUsed: 1, effectiveLimit: 1 };
        },
      },
    } as unknown as SubmitAgentTurnDeps;
    await expect(
      startChatTurn(guarded, ctx(editor), group, { message_id: root, provider: "claude", model: "claude-sonnet-5-5" }),
    ).rejects.toMatchObject({ code: "BILLING_QUOTA_EXCEEDED", statusCode: 402 });
    expect(billed).toBe(editor);
    const retry = await startChatTurn(
      deps,
      ctx(editor),
      group,
      { message_id: root, provider: "claude", model: "claude-sonnet-5-5" },
      submit,
    );
    expect(retry.replay).toBe(false);
    expect((await pool.query("SELECT count(*)::int n FROM tasks WHERE root_message_id=$1", [root])).rows[0].n).toBe(1);
  });

  test("thread pushes reach current turn author and visible explicit followers only", async () => {
    const result = await startChatTurn(deps, ctx(editor), group, { message_id: await message(editor) }, submit);
    for (const [user, source] of [
      [owner, "participation"],
      [viewer, "explicit"],
      [outsider, "explicit"],
    ])
      await pool.query(
        "INSERT INTO task_notification_followers(user_id,task_id,following,source) VALUES($1,$2,true,$3)",
        [user, result.thread_id, source],
      );
    const recipients = await loadThreadPushRecipients(pool, result.thread_id);
    expect(recipients.map((row) => row.userId).sort()).toEqual([editor, viewer].sort());
    expect(recipients.every((row) => row.url === `/chats/${group}?thread=${result.thread_id}`)).toBe(true);
    await pool.query("UPDATE task_members SET left_at=NOW() WHERE task_id=$1 AND user_id=$2", [group, viewer]);
    expect((await loadThreadPushRecipients(pool, result.thread_id)).map((row) => row.userId)).toEqual([editor]);
  });

  test("switching follow-up provider uses its default model; archived parent refuses further admission", async () => {
    const result = await startChatTurn(
      deps,
      ctx(editor),
      group,
      { message_id: await message(editor), provider: "claude", model: "claude-sonnet-5-5" },
      submit,
    );
    const next = await message(editor, result.thread_id);
    await startChatTurn(deps, ctx(editor), result.thread_id, { message_id: next, provider: "codex" }, submit);
    expect(inputs.at(-1)?.model).toBe(DEFAULT_MODEL_BY_PROVIDER.codex);
    await pool.query("UPDATE tasks SET archived_at=now() WHERE id=$1", [group]);
    let called = false;
    try {
      await expect(
        startChatTurn(
          deps,
          ctx(editor),
          result.thread_id,
          { message_id: await message(editor, result.thread_id) },
          async () => {
            called = true;
            throw new Error("unreachable");
          },
        ),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(called).toBe(false);
    } finally {
      await pool.query("UPDATE tasks SET archived_at=NULL WHERE id=$1", [group]);
    }
  });

  test("push author comes from durable latest user turn even while summary names a prior author", async () => {
    const result = await startChatTurn(deps, ctx(editor), group, { message_id: await message(editor) }, submit);
    const sessionId = sessionByThread.get(result.thread_id);
    if (!sessionId) throw new Error("missing session");
    await pool.query("UPDATE task_notification_followers SET following=false WHERE task_id=$1", [result.thread_id]);
    await pool.query(
      "INSERT INTO agent_messages(id,session_id,seq,role,message_type,content)VALUES($1,$2,1,'user','message',$3)",
      [
        randomUUID(),
        sessionId,
        JSON.stringify({ type: "message", role: "user", text: "Latest", author: { id: owner } }),
      ],
    );
    expect((await loadThreadPushRecipients(pool, result.thread_id)).map((r) => r.userId)).toEqual([owner]);
  });
});
