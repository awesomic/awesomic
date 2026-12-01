/**
 * POST /tasks/:taskId/notes — a person's message in an assigned task's chat that does not wake
 * the agent.
 *
 * An assigned task (`POST /teammate-tasks`) is a group chat between people first: they talk
 * without starting a turn, and ask the agent only when they mean to (`POST /agent/message`). A
 * note is an ordinary user line in the task's latest session, so the transcript, Recents, unread
 * markers and the agent's own history read it like any other message. No turn is queued and no
 * plan is spent, so a Free member may write one (`plan-write-guard.ts`).
 *
 * One transaction locks the session row, refuses while the agent is mid-turn (its turn numbers
 * its own lines, so a line slipped in between would collide), appends the line at the next seq,
 * moves the session's message clock (which carries the task's last activity, migration 322) and
 * marks the line read for its author. After the commit the line goes to open viewers on the same
 * live stream a sent message uses, and the other people on the task are pushed.
 */

import { createHash, randomUUID } from "node:crypto";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import { serializeJsonbContent } from "@/agent/transcript-media.ts";
import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import { optionalIdempotencyKey } from "@/api/middleware/idempotency.ts";
import { requireTaskEditor } from "@/api/middleware/require-owner.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import { authorFromContext } from "@/api/routes/agent-message.ts";
import { TEAMMATE_TASK_BODY_MAX_LENGTH } from "@/api/routes/teammate-task.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import { accountWriteEligibleUserSql } from "@/db/account-write-eligibility.ts";
import type { PgPool } from "@/db/pool.ts";
import { recordTaskParticipant } from "@/notifications/task-followers.ts";
import type { TaskAssignmentNotifier } from "@/push/task-assignment-notifier.ts";
import { ConflictError, ValidationError, WorkerError } from "@/shared/errors.ts";
import type { AgentEventEnvelope, AgentSessionStatus } from "@/shared/types/events.ts";
import { isValidUUID } from "@/shared/validation.ts";

/** The same ceiling a teammate task's request and a chat message accept. */
export const TASK_NOTE_MAX_LENGTH = TEAMMATE_TASK_BODY_MAX_LENGTH;

export const TASK_NOTE_NOT_ASSIGNED_MESSAGE = "Only an assigned task has a team chat. Ask the agent instead.";
export const TASK_NOTE_AGENT_BUSY_MESSAGE = "The agent is working in this chat. Send your message when it finishes.";

/**
 * Session states in which no turn is numbering lines, so a note may take the next seq. Every
 * other state (queued, running, compacting, awaiting a question's answer, and any state added
 * later) refuses: the guard fails closed.
 */
const NOTE_WRITABLE_SESSION_STATES: ReadonlySet<AgentSessionStatus> = new Set(["idle", "interrupted", "error"]);

export function parseTaskNoteBody(raw: unknown): { body: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError("Body must be a JSON object");
  const body = typeof (raw as Record<string, unknown>).body === "string" ? (raw as { body: string }).body.trim() : "";
  if (!body) throw new ValidationError("Invalid note", { body: "is required" });
  if (body.length > TASK_NOTE_MAX_LENGTH) {
    throw new ValidationError("Invalid note", { body: `must be at most ${TASK_NOTE_MAX_LENGTH} characters` });
  }
  return { body };
}

/** One stable message id per (task, author, Idempotency-Key), so a retried send writes one line. */
export function deriveTaskNoteMessageId(taskId: string, userId: string, idempotencyKey: string): string {
  const bytes = createHash("sha256")
    .update("task_note:")
    .update(taskId)
    .update(":")
    .update(userId)
    .update(":")
    .update(idempotencyKey)
    .digest();
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface TaskNotePosted {
  message_id: string;
  seq: number;
  /** The written line, for live delivery and the push; null on a replay (nothing new to tell). */
  envelope: AgentEventEnvelope | null;
  task_title: string | null;
}

type TaskNotePool = Pick<PgPool, "query" | "connect">;

/** The line a key already wrote, as its replay; a different line on that key is a conflict. */
async function findReplay(
  client: Pick<PgPool, "query">,
  ctx: AuthContext,
  input: { taskId: string; body: string },
  messageId: string,
): Promise<{ seq: number } | null> {
  const existing = (
    await client.query<{ seq: number; task_id: string; author_id: string | null; text: string | null }>(
      `SELECT m.seq, s.task_id, m.content->'author'->>'id' AS author_id, m.content->>'text' AS text
         FROM agent_messages m
         JOIN agent_sessions s ON s.id = m.session_id
        WHERE m.id = $1`,
      [messageId],
    )
  ).rows[0];
  if (!existing) return null;
  if (existing.task_id !== input.taskId || existing.author_id !== ctx.userId || existing.text !== input.body) {
    throw new ConflictError("Idempotency-Key was already used for a different message");
  }
  return { seq: Number(existing.seq) };
}

/** Writes one note. The caller has already checked edit access to the task. */
export async function postTaskNote(
  pool: TaskNotePool,
  ctx: AuthContext,
  input: { taskId: string; body: string },
  idempotencyKey: string | null,
): Promise<TaskNotePosted> {
  const messageId = idempotencyKey ? deriveTaskNoteMessageId(input.taskId, ctx.userId, idempotencyKey) : randomUUID();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const task = (
      await client.query<{ assigned_to: string | null; title: string | null }>(
        `SELECT assigned_to, title FROM tasks WHERE id = $1`,
        [input.taskId],
      )
    ).rows[0];
    if (!task?.assigned_to) throw new ConflictError(TASK_NOTE_NOT_ASSIGNED_MESSAGE);

    // The task's latest live session, the one Recents and the transcript read. Locked, so a turn
    // cannot be claimed while the line is written and the next seq cannot be taken twice.
    const session = (
      await client.query<{ id: string; status: AgentSessionStatus }>(
        `SELECT id, status
           FROM agent_sessions
          WHERE task_id = $1 AND status <> 'archived'
          ORDER BY COALESCE(last_message_at, updated_at, created_at) DESC, id DESC
          LIMIT 1
          FOR UPDATE`,
        [input.taskId],
      )
    ).rows[0];
    if (!session) throw new ConflictError(TASK_NOTE_NOT_ASSIGNED_MESSAGE);
    // A retried send is answered under the lock, so two concurrent sends on one key never both
    // reach the insert; a retry is answered even if the agent has started since.
    const replay = await findReplay(client, ctx, input, messageId);
    if (replay) {
      await client.query("ROLLBACK");
      return { message_id: messageId, seq: replay.seq, envelope: null, task_title: task.title };
    }
    if (!NOTE_WRITABLE_SESSION_STATES.has(session.status)) throw new ConflictError(TASK_NOTE_AGENT_BUSY_MESSAGE);

    const eligible = await client.query(accountWriteEligibleUserSql("$1", "share"), [ctx.userId]);
    if (!eligible.rows[0])
      throw new WorkerError("Account deletion is in progress", "ACCOUNT_DELETION_IN_PROGRESS", 403);

    const seq =
      Number(
        (
          await client.query<{ seq: number | null }>(
            `SELECT MAX(seq) AS seq FROM agent_messages WHERE session_id = $1`,
            [session.id],
          )
        ).rows[0]?.seq ?? 0,
      ) + 1;
    const content = { type: "message", role: "user", text: input.body, author: authorFromContext(ctx) } as const;
    const inserted = await client.query<{ created_at: Date }>(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
       VALUES ($1, $2, $3, 'user', 'message', $4::jsonb, now())
       ON CONFLICT (id) DO NOTHING
       RETURNING created_at`,
      [messageId, session.id, seq, serializeJsonbContent(content)],
    );
    if (!inserted.rows[0]) {
      // The same key landed through another session's lock (a session opened in between): the
      // committed line is the answer.
      const raced = await findReplay(client, ctx, input, messageId);
      await client.query("ROLLBACK");
      if (!raced) throw new ConflictError("This message is still being saved. Try again in a moment.");
      return { message_id: messageId, seq: raced.seq, envelope: null, task_title: task.title };
    }
    const createdAt = inserted.rows[0].created_at;
    // The session's message clock carries the task's last activity (migration 322's trigger), the
    // same write a sent message makes.
    await client.query(`UPDATE agent_sessions SET last_message_at = $2, updated_at = now() WHERE id = $1`, [
      session.id,
      createdAt,
    ]);
    // The author wrote in the chat, so they follow it as a participant (never over an Unfollow).
    await recordTaskParticipant(client, { userId: ctx.userId, taskId: input.taskId });
    // The author wrote it, so it is read for them.
    await client.query(
      `INSERT INTO chat_read_receipts (user_id, task_id, last_read_activity_at, viewed_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (user_id, task_id) DO UPDATE
       SET last_read_activity_at = GREATEST(chat_read_receipts.last_read_activity_at, EXCLUDED.last_read_activity_at),
           viewed_at = now()`,
      [ctx.userId, input.taskId, createdAt],
    );
    await client.query("COMMIT");
    return {
      message_id: messageId,
      seq,
      task_title: task.title,
      envelope: {
        id: messageId,
        session_id: session.id,
        seq,
        role: "user",
        message_type: "message",
        content,
        parent_id: null,
        subagent_id: null,
        created_at: createdAt,
      },
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export interface TaskNoteDeps {
  pool: PgPool;
  bus: Pick<ChatEventBus, "publish">;
  notifier?: Pick<TaskAssignmentNotifier, "notifyTaskNote">;
}

export function createTaskNoteHandler(deps: TaskNoteDeps) {
  return async function handleTaskNote(req: Request, taskId: string, ctx: AuthContext): Promise<Response> {
    if (!isValidUUID(taskId)) throw new ValidationError("taskId must be a valid UUID");
    const { body } = parseTaskNoteBody(await readJsonBody(req));
    await requireTaskEditor(deps.pool, taskId, ctx);
    const posted = await postTaskNote(deps.pool, ctx, { taskId, body }, optionalIdempotencyKey(req));
    if (posted.envelope) {
      // Committed: open viewers get the line now; a missed live event is replayed from the
      // transcript on reconnect, so a failed publish never fails the send.
      try {
        deps.bus.publish(posted.envelope);
      } catch {
        // Replay repairs live delivery.
      }
      deps.notifier?.notifyTaskNote({
        taskId,
        messageId: posted.message_id,
        authorId: ctx.userId,
        authorName: ctx.name,
        text: body,
        createdAt: posted.envelope.created_at,
      });
    }
    return jsonResponse({ message_id: posted.message_id, seq: posted.seq }, posted.envelope ? 201 : 200);
  };
}

export function createTaskNoteRouteEntries(deps: {
  pool: PgPool;
  chatEventBus?: ChatEventBus;
  taskAssignmentNotifier?: Pick<TaskAssignmentNotifier, "notifyTaskNote">;
  withAuth: (handler: AuthHandler) => (req: Request) => Promise<Response>;
}): RouteEntry<AuthContext>[] {
  if (!deps.chatEventBus) return [];
  const post = createTaskNoteHandler({
    pool: deps.pool,
    bus: deps.chatEventBus,
    notifier: deps.taskAssignmentNotifier,
  });
  return [
    {
      id: "tasks.notes.create",
      method: "POST",
      path: "/tasks/:taskId(uuid)/notes",
      access: "auth",
      handler: (req, routeCtx) =>
        withErrorHandler(deps.withAuth((authedReq, ctx) => post(authedReq, routeCtx.params.taskId ?? "", ctx)))(req),
    },
  ];
}
