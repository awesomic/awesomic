import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createRouteDispatcher } from "@/api/route-registry.ts";
import { ConflictError, ValidationError } from "@/shared/errors.ts";
import {
  createTaskNoteRouteEntries,
  deriveTaskNoteMessageId,
  parseTaskNoteBody,
  postTaskNote,
  TASK_NOTE_AGENT_BUSY_MESSAGE,
  TASK_NOTE_MAX_LENGTH,
  TASK_NOTE_NOT_ASSIGNED_MESSAGE,
} from "../task-notes.ts";

const TASK = "11111111-1111-4111-8111-111111111111";
const SESSION = "22222222-2222-4222-8222-222222222222";
const USER = "33333333-3333-4333-8333-333333333333";

const ctx: AuthContext = {
  userId: USER,
  email: "dana@x.test",
  name: "Dana",
  avatarUrl: null,
  userRole: "user",
  sessionToken: "t",
  teamId: "44444444-4444-4444-8444-444444444444",
  teamName: "Team",
  teamRole: "member",
};

describe("parseTaskNoteBody", () => {
  test("trims the message and refuses a blank, oversized or non-object body", () => {
    expect(parseTaskNoteBody({ body: "  Draft is up  " })).toEqual({ body: "Draft is up" });
    expect(() => parseTaskNoteBody({ body: "   " })).toThrow(ValidationError);
    expect(() => parseTaskNoteBody({ body: "x".repeat(TASK_NOTE_MAX_LENGTH + 1) })).toThrow(ValidationError);
    expect(() => parseTaskNoteBody([])).toThrow(ValidationError);
  });
});

describe("deriveTaskNoteMessageId", () => {
  test("one id per task, author and key", () => {
    const id = deriveTaskNoteMessageId(TASK, USER, "k1");
    expect(id).toBe(deriveTaskNoteMessageId(TASK, USER, "k1"));
    expect(id).not.toBe(deriveTaskNoteMessageId(TASK, USER, "k2"));
    expect(id).not.toBe(deriveTaskNoteMessageId(TASK, "someone-else", "k1"));
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

function fakePool(opts: {
  assignedTo?: string | null;
  sessionStatus?: string | null;
  maxSeq?: number;
  existing?: { seq: number; task_id: string; author_id: string; text: string };
  /** Another request on the same key commits between the probe and the insert. */
  racedExisting?: { seq: number; task_id: string; author_id: string; text: string };
}) {
  let inserted = false;
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const createdAt = new Date("2026-10-23T10:00:00.000Z");
  const client = {
    async query(sql: string, params: unknown[] = []) {
      statements.push({ sql, params });
      if (sql.includes("SELECT assigned_to, title FROM tasks")) {
        return { rows: [{ assigned_to: opts.assignedTo === undefined ? "assignee" : opts.assignedTo, title: "Logo" }] };
      }
      if (sql.includes("FROM agent_messages m")) {
        const row = opts.existing ?? (inserted ? opts.racedExisting : undefined);
        return { rows: row ? [row] : [] };
      }
      if (sql.includes("FROM agent_sessions") && sql.includes("FOR UPDATE")) {
        return { rows: opts.sessionStatus === null ? [] : [{ id: SESSION, status: opts.sessionStatus ?? "idle" }] };
      }
      if (sql.includes("FROM users WHERE id")) return { rows: [{ id: USER }] };
      if (sql.includes("MAX(seq)")) return { rows: [{ seq: opts.maxSeq ?? 4 }] };
      if (sql.includes("INSERT INTO agent_messages")) {
        inserted = true;
        return { rows: opts.racedExisting ? [] : [{ created_at: createdAt }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  return {
    pool: { connect: async () => client, query: client.query } as unknown as Parameters<typeof postTaskNote>[0],
    statements,
    createdAt,
  };
}

describe("postTaskNote", () => {
  test("appends a user line at the next seq, moves the session clock, marks it read for the author, then commits", async () => {
    const { pool, statements, createdAt } = fakePool({ maxSeq: 4 });
    const posted = await postTaskNote(pool, ctx, { taskId: TASK, body: "Draft is up" }, "key-1");
    expect(posted.seq).toBe(5);
    expect(posted.message_id).toBe(deriveTaskNoteMessageId(TASK, USER, "key-1"));
    expect(posted.envelope).toMatchObject({
      session_id: SESSION,
      seq: 5,
      role: "user",
      message_type: "message",
      content: { text: "Draft is up", author: { id: USER, name: "Dana" } },
    });
    const insert = statements.find((s) => s.sql.includes("INSERT INTO agent_messages"));
    expect(insert?.sql).toContain("'user', 'message'");
    expect(statements.some((s) => s.sql.includes("UPDATE agent_sessions SET last_message_at"))).toBe(true);
    const receipt = statements.find((s) => s.sql.includes("INSERT INTO chat_read_receipts"));
    expect(receipt?.params).toEqual([USER, TASK, createdAt]);
    expect(statements.at(-1)?.sql).toBe("COMMIT");
    // Nothing here queues a turn.
    expect(statements.some((s) => /agent_turn|enqueue/i.test(s.sql))).toBe(false);
  });

  test("a retry is looked up under the session lock, so concurrent sends on one key never both insert", async () => {
    const existing = { seq: 7, task_id: TASK, author_id: USER, text: "Draft is up" };
    const { pool, statements } = fakePool({ existing });
    await postTaskNote(pool, ctx, { taskId: TASK, body: "Draft is up" }, "key-1");
    const lock = statements.findIndex((s) => s.sql.includes("FOR UPDATE"));
    const probe = statements.findIndex((s) => s.sql.includes("FROM agent_messages m"));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(probe).toBeGreaterThan(lock);
  });

  test("a same-key line that commits between the probe and the insert answers as the replay, not a 500", async () => {
    const racedExisting = { seq: 9, task_id: TASK, author_id: USER, text: "Draft is up" };
    const { pool, statements } = fakePool({ racedExisting });
    const posted = await postTaskNote(pool, ctx, { taskId: TASK, body: "Draft is up" }, "key-1");
    expect(posted).toMatchObject({ seq: 9, envelope: null });
    expect(statements.find((s) => s.sql.includes("INSERT INTO agent_messages"))?.sql).toContain(
      "ON CONFLICT (id) DO NOTHING",
    );
    expect(statements.at(-1)?.sql).toBe("ROLLBACK");
  });

  test("the author follows as a participant, never overriding an Unfollow", async () => {
    const { pool, statements } = fakePool({});
    await postTaskNote(pool, ctx, { taskId: TASK, body: "Hi" }, null);
    const follow = statements.find((s) => s.sql.includes("INSERT INTO task_notification_followers"));
    expect(follow?.sql).toContain("'participation'");
    expect(follow?.sql).toContain("ON CONFLICT (user_id, task_id) DO NOTHING");
    expect(follow?.params).toEqual([USER, TASK]);
  });

  test("refuses a task nobody assigned, and writes nothing", async () => {
    const { pool, statements } = fakePool({ assignedTo: null });
    await expect(postTaskNote(pool, ctx, { taskId: TASK, body: "Hi" }, null)).rejects.toThrow(
      TASK_NOTE_NOT_ASSIGNED_MESSAGE,
    );
    expect(statements.some((s) => s.sql.includes("INSERT"))).toBe(false);
    expect(statements.at(-1)?.sql).toBe("ROLLBACK");
  });

  test.each([
    "queued",
    "running",
    "compacting",
    "awaiting_user",
    "some_future_state",
  ])("refuses while the session is %s: the agent numbers its own lines", async (sessionStatus) => {
    const { pool, statements } = fakePool({ sessionStatus });
    await expect(postTaskNote(pool, ctx, { taskId: TASK, body: "Hi" }, null)).rejects.toThrow(
      TASK_NOTE_AGENT_BUSY_MESSAGE,
    );
    expect(statements.some((s) => s.sql.includes("INSERT"))).toBe(false);
  });

  test("a retried send answers with the line already written; another text on that key is refused", async () => {
    const id = deriveTaskNoteMessageId(TASK, USER, "key-1");
    const existing = { seq: 7, task_id: TASK, author_id: USER, text: "Draft is up" };
    const replay = await postTaskNote(fakePool({ existing }).pool, ctx, { taskId: TASK, body: "Draft is up" }, "key-1");
    expect(replay).toMatchObject({ message_id: id, seq: 7, envelope: null });
    await expect(
      postTaskNote(fakePool({ existing }).pool, ctx, { taskId: TASK, body: "Other" }, "key-1"),
    ).rejects.toBeInstanceOf(ConflictError);
  });
});

describe("POST /tasks/:taskId/notes", () => {
  test("is mounted where live chat events exist, and answers the new line after publishing it", async () => {
    const { pool } = fakePool({});
    const access = {
      query: async (sql: string) =>
        sql.includes("SELECT created_by, team_id, project_id, kind, parent_task_id FROM tasks")
          ? { rows: [{ created_by: USER, team_id: ctx.teamId, project_id: null }] }
          : { rows: [] },
    };
    const published: unknown[] = [];
    const notes: unknown[] = [];
    const entries = createTaskNoteRouteEntries({
      pool: { ...access, connect: (pool as unknown as { connect: () => unknown }).connect } as never,
      chatEventBus: { publish: (event: unknown) => published.push(event) } as never,
      taskAssignmentNotifier: { notifyTaskNote: (input) => notes.push(input) },
      withAuth: (handler) => (req) => handler(req, ctx),
    });
    expect(entries.map((entry) => entry.id)).toEqual(["tasks.notes.create"]);
    expect(createTaskNoteRouteEntries({ pool: {} as never, withAuth: () => async () => new Response() })).toEqual([]);

    const dispatcher = createRouteDispatcher({
      entries,
      hasAuthCredential: () => true,
      requireAuth: false,
      unauthorizedResponse: () => new Response(null, { status: 401 }),
    });
    const res = await dispatcher.handle(
      new Request(`http://test/tasks/${TASK}/notes`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ body: "Draft is up" }),
      }),
    );
    expect(res?.status).toBe(201);
    expect(await res?.json()).toMatchObject({ seq: 5 });
    expect(published).toHaveLength(1);
    expect(notes).toMatchObject([{ taskId: TASK, authorId: USER, authorName: "Dana", text: "Draft is up" }]);
  });
});
