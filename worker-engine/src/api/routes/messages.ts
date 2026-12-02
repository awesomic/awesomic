/**
 * Project messages CRUD — Sprint 3 §5.
 *
 *   GET    /api/projects/:project_id/messages?limit=N&before=cursor  — list
 *   POST   /api/projects/:project_id/messages                        — create
 *
 * Project-scoped chat. Each row is a message; rows with a non-null
 * `task_id` represent a generation kicked off from chat (the UI renders
 * them as a "task card" inside the chat stream). Plain comments have a
 * NULL task_id.
 *
 * Threading via `parent_message_id` self-FK is in the schema but the v1
 * UI is linear — replies render alongside the parent for now.
 */

import {
  createProjectAccessMiddleware,
  type ProjectAccessContext,
  projectIdFromPath,
} from "@/api/middleware/project-access.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { authorizeTaskAccess } from "@/projects/collaboration.ts";
import { externalTalentChatScopeSql } from "@/projects/external-talent-access.ts";
import { ValidationError } from "@/shared/errors.ts";

// ────────────────────────────────────────────────────────────────────
// Validation
// ────────────────────────────────────────────────────────────────────

export const MAX_BODY_LENGTH = 10_000;

export function validateBody(raw: unknown): string {
  if (typeof raw !== "string") throw new ValidationError("body must be a string");
  const trimmed = raw.trim();
  if (!trimmed) throw new ValidationError("body must be non-empty");
  if (trimmed.length > MAX_BODY_LENGTH) {
    throw new ValidationError(`body must be ≤${MAX_BODY_LENGTH} characters`);
  }
  return trimmed;
}

export function validateOptionalUuid(raw: unknown, field: string): string | null {
  if (raw == null) return null;
  if (typeof raw !== "string") throw new ValidationError(`${field} must be a string or null`);
  if (!/^[a-f0-9-]{36}$/.test(raw)) throw new ValidationError(`${field} must be a UUID`);
  return raw;
}

export function parseLimit(raw: string | null): number {
  if (!raw) return 50;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return 50;
  return Math.min(n, 200);
}

export function parseBeforeCursor(raw: string | null): string | null {
  if (!raw) return null;
  return parseMessageCursor(raw)?.createdAt ?? null;
}

export interface MessageCursor {
  createdAt: string;
  id: string | null;
}

export function parseMessageCursor(raw: string | null): MessageCursor | null {
  if (!raw) return null;
  const [createdAt, id] = raw.split("|", 2);
  if (!createdAt) {
    throw new ValidationError("before must start with an ISO 8601 timestamp");
  }
  if (!/^\d{4}-\d{2}-\d{2}T/.test(createdAt)) {
    throw new ValidationError("before must start with an ISO 8601 timestamp");
  }
  if (id != null && !/^[a-f0-9-]{36}$/.test(id)) {
    throw new ValidationError("before cursor id must be a UUID");
  }
  return { createdAt, id: id ?? null };
}

export function encodeMessageCursor(row: { created_at?: string | Date; id?: string } | undefined): string | null {
  if (!row?.created_at || !row.id) return null;
  const createdAt = row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at;
  return `${createdAt}|${row.id}`;
}

// ────────────────────────────────────────────────────────────────────
// Route handlers
// ────────────────────────────────────────────────────────────────────

/** A message a talent on the Marketplace grant alone may read: their own, or one about a chat they may see. */
function talentVisibleMessageSql(messageSql: string, userIdSql: string): string {
  return `(${messageSql}.author_id = ${userIdSql} OR EXISTS (
    SELECT 1 FROM tasks message_task
     WHERE message_task.id = ${messageSql}.task_id
       AND ${externalTalentChatScopeSql("message_task", userIdSql)}
  ))`;
}

export function createMessagesRoutes(pool: PgPool) {
  const { withProjectAccess } = createProjectAccessMiddleware(pool);

  const listPattern = /^\/projects\/([a-f0-9-]{36})\/messages/;

  // ── GET /api/projects/:project_id/messages?limit=N&before=cursor
  //
  // Returns the most-recent N messages for the project, ordered by
  // created_at DESC. Caller paginates older history by passing the
  // oldest message's `created_at` back as `before`. Soft-deleted rows
  // are excluded so the partial index covers the query.
  async function listMessages(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const url = new URL(req.url);
    const limit = parseLimit(url.searchParams.get("limit"));
    const before = parseMessageCursor(url.searchParams.get("before"));

    const params: unknown[] = [ctx.projectId];
    let cursorClause = "";
    if (before) {
      params.push(before.createdAt);
      if (before.id) {
        params.push(before.id);
        cursorClause = ` AND (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
      } else {
        cursorClause = ` AND created_at < $${params.length}::timestamptz`;
      }
    }
    // A talent on the Marketplace grant alone reads only their own messages and the ones
    // about their task's chats: a message names the chat whose first prompt it carries.
    let talentClause = "";
    if (ctx.externalTalent !== null) {
      params.push(ctx.userId);
      talentClause = ` AND ${talentVisibleMessageSql("project_messages", `$${params.length}::uuid`)}`;
    }
    params.push(limit);

    const res = await pool.query(
      `SELECT id, project_id, author_id, body, task_id, parent_message_id,
              metadata, created_at, updated_at
       FROM project_messages
       WHERE project_id = $1 AND deleted_at IS NULL${cursorClause}${talentClause}
       ORDER BY created_at DESC, id DESC
       LIMIT $${params.length}`,
      params,
    );
    // Caller knows there's more if rows.length === limit; surface a
    // `next_cursor` field rather than making the client re-derive it.
    const last = res.rows[res.rows.length - 1] as { created_at?: string; id?: string } | undefined;
    const nextCursor = res.rows.length === limit ? encodeMessageCursor(last) : null;
    return jsonResponse({ messages: res.rows, next_cursor: nextCursor });
  }

  // ── POST /api/projects/:project_id/messages
  //
  // Creates a new message. Body required. Optional `task_id` links the
  // message to an existing task (chat surfaces the task card inline).
  // Optional `parent_message_id` makes this a threaded reply. Author is
  // taken from the auth context — clients cannot impersonate.
  async function createMessage(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const raw = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const body = validateBody(raw.body);
    const taskId = validateOptionalUuid(raw.task_id, "task_id");
    const parentMessageId = validateOptionalUuid(raw.parent_message_id, "parent_message_id");

    // task_id must belong to this project — guards against a teammate
    // linking a chat message to a task in someone else's private
    // project. Only check if a value was passed.
    if (taskId !== null) {
      const taskCheck = await pool.query<{ project_id: string | null }>(`SELECT project_id FROM tasks WHERE id = $1`, [
        taskId,
      ]);
      const taskProjectId = taskCheck.rows[0]?.project_id ?? null;
      if (taskProjectId !== ctx.projectId) {
        throw new ValidationError("task_id must belong to this project");
      }
      if (
        ctx.externalTalent !== null &&
        !(await authorizeTaskAccess(
          pool,
          { id: taskId, createdBy: null, teamId: null, projectId: ctx.projectId },
          ctx,
          "view",
        ))
      ) {
        throw new ValidationError("task_id must belong to this project");
      }
    }

    // parent_message_id must also live in this project — same threat
    // model as above. Cross-project threading is a leak, not a feature.
    if (parentMessageId !== null) {
      const parentCheck = await pool.query<{ project_id: string }>(
        `SELECT project_id FROM project_messages WHERE id = $1 AND deleted_at IS NULL`,
        [parentMessageId],
      );
      if (parentCheck.rows[0]?.project_id !== ctx.projectId) {
        throw new ValidationError("parent_message_id must belong to this project");
      }
      if (ctx.externalTalent !== null) {
        const visible = await pool.query(
          `SELECT 1 FROM project_messages WHERE id = $1 AND ${talentVisibleMessageSql("project_messages", "$2::uuid")}`,
          [parentMessageId, ctx.userId],
        );
        if (!visible.rowCount) throw new ValidationError("parent_message_id must belong to this project");
      }
    }

    const res = await pool.query(
      `INSERT INTO project_messages (project_id, author_id, body, task_id, parent_message_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, project_id, author_id, body, task_id, parent_message_id,
                 metadata, created_at, updated_at`,
      [ctx.projectId, ctx.userId || null, body, taskId, parentMessageId],
    );
    return jsonResponse({ message: res.rows[0] }, 201);
  }

  return {
    listMessages: withProjectAccess(projectIdFromPath(listPattern))(listMessages),
    createMessage: withProjectAccess(projectIdFromPath(listPattern), "edit")(createMessage),
  };
}
