import { createTaskStore } from "@/api/task-db.ts";
import { canEditChat, canOpenChat, legacyTaskKindSql } from "@/projects/chat-access.ts";
import {
  deleteTaskAndPrimaryWorkItem,
  syncLegacyTaskWorkItem,
  withWorkItemTransaction,
} from "@/tasks/work-item-dual-write.ts";
/**
 * The project's other chats, as an agent may see and change them.
 *
 * Every function takes the CURRENT chat and the user message of the current
 * turn, never a caller-chosen project or person: the project is the current
 * chat's project, and the actor is the human who wrote that message. A turn
 * with no such human (a scheduled fire, a detached author, a child run) has no
 * actor and every function fails closed. Access to each other chat is the
 * chat page's own rule (`canOpenChat` / `canEditChat`): view to list and read,
 * edit to archive or post (and to rename the current chat). Only reading reaches
 * past this project, to a chat whose link the user pasted. A chat the actor cannot view is reported exactly
 * like one that does not exist.
 *
 * A post is one assistant-role note in the target chat, labeled with the chat
 * it came from (`content.agentPost`), followed by one explicitly queued target
 * turn. The queue is injected by the host so the write and dispatch paths stay
 * separate and existing loop-prevention/access checks remain in force. A post
 * into a chat that is running a turn is queued at once behind that turn, like a
 * message a person sends while the agent works: the worker writes the labeled
 * note when it starts the queued turn. A `project_chat_held_posts` row keeps
 * the post counted and recoverable until that note exists.
 */

import { randomUUID } from "node:crypto";
import { DEFAULT_MODEL_BY_PROVIDER } from "@/agent/default-models.ts";
import { isOptionalStudioMediaPolicy, type StudioMediaPolicy } from "@/agent/message-execution-context.ts";
import { RUN_AGENT_PROMPT_MAX } from "@/agent/run-agent/contract.ts";
import { agentSessionStopGeneration } from "@/agent/session.ts";
import { cleanTitle, sanitizeTitle } from "@/agent/title-generator.ts";
import { USER_TURN_MESSAGE_TYPES_SQL } from "@/agent/user-turn-message-types.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { AgentMessageQueue } from "@/api/routes/agent-message.ts";
import { resolveTurnPayerTeamId } from "@/billing/turn-payer-team.ts";
import type { PgPool } from "@/db/pool.ts";
import { readableAgentMessagePredicateSql } from "@/lib/readable-chat-message.ts";
import { createMarketplaceProvider } from "@/marketplace/client.ts";
import { loadMarketplaceConfig } from "@/marketplace/config.ts";
import { createOperatorHumanArchive, type OperatorHumanArchive } from "@/marketplace/human-archive-route-entries.ts";
import { markTaskArchived } from "@/modules/tasks/index.ts";
import {
  accessRoleAllows,
  authorizeProjectForActor,
  authorizeTaskAccess,
  resolveProjectAccess,
} from "@/projects/collaboration.ts";
import { externalTalentChatScopeSql } from "@/projects/external-talent-access.ts";
import { createLogger } from "@/shared/logger.ts";
import type { AgentEventEnvelope, AgentPostPayload, AgentProviderId, MessagePayload } from "@/shared/types/events.ts";
import { isValidUUID } from "@/shared/validation.ts";
import { transaction } from "@/tasks/work-items.ts";
import {
  chatActivity,
  currentSessionActivitySql,
  HELD_POST_NOTE_EXISTS_SQL,
  type ProjectChatActivity,
  TARGET_BUSY_STATUSES,
} from "./chat-activity.ts";
import { parseQueuedAgentPost, projectChatDeliveryInputSql } from "./project-chat-delivery-input.ts";
import { type NewChatRouteRequest, postedTurnModelRefusal, resolveNewChatRoute } from "./project-chat-route.ts";

export const PROJECT_CHATS_LIST_MAX = 25;
export const PROJECT_CHATS_READ_MAX = 40;
export const PROJECT_CHATS_ARCHIVE_MAX = 20;
/**
 * Longest note `post_message` and `create_chat` deliver. The note becomes the
 * destination chat's next turn, which takes a person's message of any realistic
 * length, so it gets the bound `run_agent` puts on a task one agent hands
 * another rather than a display limit. It was 8,000, and an 8,468-character
 * hand-off was refused whole (production 03.11).
 */
export const PROJECT_CHATS_TEXT_MAX = RUN_AGENT_PROMPT_MAX;
export const PROJECT_CHATS_TITLE_MAX = 120;
/** Posts plus created chats one turn may write, counted from what it persisted. */
export const PROJECT_CHATS_WRITES_PER_TURN = 10;
const PREVIEW_CHARS = 160;
const READ_TEXT_CHARS = 2_000;

type Actor = Pick<AuthContext, "userId" | "email" | "userRole" | "teamId" | "teamRole">;

interface ProjectChatsScope {
  taskId: string;
  messageId: string;
}

export interface ProjectChatsContext {
  actor: Actor;
  actorName: string;
  projectId: string;
  taskId: string;
  taskTitle: string;
  messageId: string;
  messageCreatedAt: Date;
  provider: AgentProviderId;
  projectChatDeliveryDepth: number;
  /**
   * The Studio media fact the source turn was admitted with, minted by that
   * person's own quota check. A post's destination turn carries it, so the
   * person's agent can make images there as in their own chat; the broker still
   * checks their balance and team model list per request. Absent when the
   * source turn had none — the destination turn then has none either.
   */
  studioMediaPolicy?: StudioMediaPolicy;
}

export type ProjectChatsTurnQueue = Pick<AgentMessageQueue, "enqueueAgentTurn">;

/**
 * The human behind this turn, or null. A message counts as human-written only
 * when it is the root user message of this chat, its author resolves to an
 * enabled user, and it carries that user's email: the scheduler writes its fires
 * under the schedule owner's id with an empty email, and an execution row names
 * the message it fired. The actor must still be able to see the current chat.
 */
export async function resolveProjectChatsContext(
  pool: PgPool,
  scope: ProjectChatsScope,
): Promise<ProjectChatsContext | null> {
  if (!isValidUUID(scope.taskId) || !isValidUUID(scope.messageId)) return null;
  const result = await pool.query<{
    user_id: string;
    user_email: string;
    user_role: string;
    user_name: string | null;
    team_id: string | null;
    team_role: string | null;
    project_id: string;
    created_by: string | null;
    task_team_id: string | null;
    title: string | null;
    provider: AgentProviderId;
    message_created_at: Date;
    project_chat_delivery_depth: number;
    studio_media_policy: unknown;
  }>(
    `SELECT u.id AS user_id, u.email AS user_email, u.role AS user_role, u.name AS user_name, tm.team_id, tm.role AS team_role,
            t.project_id, t.created_by, t.team_id AS task_team_id, t.title, s.provider,
            am.created_at AS message_created_at,
            am.content->'executionContext'->'studioMediaPolicy' AS studio_media_policy,
            CASE WHEN am.content->>'projectChatDeliveryDepth' ~ '^[0-9]+$'
                 THEN (am.content->>'projectChatDeliveryDepth')::int ELSE 0 END AS project_chat_delivery_depth
       FROM (SELECT * FROM tasks t WHERE ${legacyTaskKindSql("t")}) t
       JOIN projects p ON p.id = t.project_id AND p.status = 'active'
       JOIN agent_sessions s ON s.task_id = t.id
       JOIN agent_messages am ON am.session_id = s.id
       JOIN users u ON u.id::text = am.content->'author'->>'id' AND u.disabled = FALSE
       LEFT JOIN memberships tm ON tm.user_id = u.id AND tm.team_id = u.team_id
      WHERE t.id = $1 AND am.id = $2 AND am.role = 'user'
        AND am.message_type IN ${USER_TURN_MESSAGE_TYPES_SQL} AND am.parent_id IS NULL AND am.subagent_id IS NULL
        AND NULLIF(BTRIM(am.content->'author'->>'email'), '') IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM scheduled_run_executions sre WHERE sre.message_id = am.id)
      LIMIT 1`,
    [scope.taskId, scope.messageId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const actor: Actor = {
    userId: row.user_id,
    email: row.user_email,
    userRole: row.user_role,
    teamId: row.team_id,
    teamRole: row.team_role,
  };
  const canSeeCurrent = await authorizeTaskAccess(
    pool,
    { id: scope.taskId, createdBy: row.created_by, teamId: row.task_team_id, projectId: row.project_id },
    actor,
  );
  if (!canSeeCurrent) return null;
  return {
    actor,
    actorName: row.user_name?.trim() || "A teammate",
    projectId: row.project_id,
    taskId: scope.taskId,
    taskTitle: row.title?.trim() || "Untitled chat",
    messageId: scope.messageId,
    messageCreatedAt: new Date(row.message_created_at),
    provider: row.provider,
    projectChatDeliveryDepth: row.project_chat_delivery_depth,
    ...mediaPolicyField(row.studio_media_policy ?? undefined),
  };
}

/** A stored media fact as a queue field: only an exact valid one is carried; anything else is none. */
export function mediaPolicyField(raw: unknown): { studioMediaPolicy?: StudioMediaPolicy } {
  return raw !== undefined && isOptionalStudioMediaPolicy(raw) ? { studioMediaPolicy: { kind: raw.kind } } : {};
}

/**
 * Whether the actor holds `capability` on chats of this project by project
 * role. Without it the queries below narrow to the actor's own chats
 * (`created_by = actor`); opening one still needs the role (`authorizeTaskAccess`).
 */
async function projectAllows(ctx: ProjectChatsContext, pool: PgPool, capability: "view" | "edit"): Promise<boolean> {
  return authorizeTaskAccess(
    pool,
    { id: null, createdBy: null, teamId: null, projectId: ctx.projectId },
    ctx.actor,
    capability,
  );
}

/** How many other chats the actor can see; the per-turn pointer line uses it. */
export async function countProjectChats(pool: PgPool, ctx: ProjectChatsContext): Promise<number> {
  const all = await projectAllows(ctx, pool, "view");
  const result = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM (SELECT * FROM tasks t WHERE ${legacyTaskKindSql("t")}) t
      WHERE t.project_id = $1 AND t.id <> $2 AND t.archived_at IS NULL AND ($3::boolean OR t.created_by = $4::uuid)
        AND ${externalTalentChatScopeSql("t", "$4::uuid")}`,
    [ctx.projectId, ctx.taskId, all, ctx.actor.userId],
  );
  return Number(result.rows[0]?.count ?? 0);
}

interface ListedChat {
  chat_id: string;
  title: string;
  updated_at: string;
  archived: boolean;
  activity: ProjectChatActivity;
  last_message: { role: "user" | "assistant"; text: string } | null;
}

export async function listProjectChats(
  pool: PgPool,
  ctx: ProjectChatsContext,
  input: { query?: string; includeArchived?: boolean; limit?: number; cursor?: string },
): Promise<{ chats: ListedChat[]; next_cursor: string | null }> {
  const limit = clampInt(input.limit, 1, PROJECT_CHATS_LIST_MAX, PROJECT_CHATS_LIST_MAX);
  const all = await projectAllows(ctx, pool, "view");
  const params: unknown[] = [ctx.projectId, ctx.taskId, all, ctx.actor.userId];
  const where = [
    "t.project_id = $1",
    "t.id <> $2",
    "($3::boolean OR t.created_by = $4::uuid)",
    "t.source = 'agent'",
    externalTalentChatScopeSql("t", "$4::uuid"),
  ];
  if (!input.includeArchived) where.push("t.archived_at IS NULL");
  const query = input.query?.trim();
  if (query) {
    params.push(`%${escapeLike(query)}%`);
    where.push(`t.title ILIKE $${params.length}`);
  }
  const cursor = parseListCursor(input.cursor);
  if (cursor) {
    params.push(cursor.updatedAt, cursor.id);
    where.push(`(t.updated_at, t.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }
  params.push(limit + 1);
  const result = await pool.query<{
    id: string;
    title: string | null;
    updated_at: Date;
    cursor_at: string;
    archived: boolean;
    session_status: string | null;
    delivery_pending: boolean | null;
    last_role: "user" | "assistant" | null;
    last_text: string | null;
  }>(
    `SELECT t.id, LEFT(t.title, 200) AS title, t.updated_at, t.updated_at::text AS cursor_at,
            t.archived_at IS NOT NULL AS archived,
            act.status AS session_status, act.delivery_pending,
            lm.role AS last_role, lm.text AS last_text
       FROM (SELECT * FROM tasks t WHERE ${legacyTaskKindSql("t")}) t
       LEFT JOIN LATERAL (
         SELECT am.role, LEFT(am.content->>'text', ${PREVIEW_CHARS}) AS text
           FROM agent_sessions s JOIN agent_messages am ON am.session_id = s.id
          WHERE s.task_id = t.id AND ${readableAgentMessagePredicateSql("am")}
            AND am.role IN ('user', 'assistant') AND am.parent_id IS NULL AND am.subagent_id IS NULL
            AND NOT ${projectChatDeliveryInputSql("am")}
          ORDER BY s.created_at DESC, s.id DESC, am.seq DESC
          LIMIT 1
       ) lm ON TRUE
       LEFT JOIN LATERAL (${currentSessionActivitySql("t.id")}) act ON TRUE
      WHERE ${where.join(" AND ")}
      ORDER BY t.updated_at DESC, t.id DESC
      LIMIT $${params.length}`,
    params,
  );
  const rows = result.rows.slice(0, limit);
  const last = rows.at(-1);
  return {
    chats: rows.map((row) => ({
      chat_id: row.id,
      title: row.title?.trim() || "Untitled chat",
      updated_at: new Date(row.updated_at).toISOString(),
      archived: row.archived,
      activity: chatActivity(row.session_status, row.delivery_pending === true),
      last_message: row.last_role && row.last_text ? { role: row.last_role, text: row.last_text } : null,
    })),
    next_cursor: result.rows.length > limit && last ? `${last.cursor_at}|${last.id}` : null,
  };
}

interface TargetChat {
  id: string;
  title: string;
  created_by: string | null;
  team_id: string | null;
  archived: boolean;
}

type TargetResolution = { ok: true; chat: TargetChat } | { ok: false; status: "not_found" | "forbidden" };

/**
 * One chat the actor can see, or `not_found` — a missing chat and a chat the
 * actor cannot view answer the same. Reading (`view`) reaches any chat the actor
 * could open from its link, since a pasted `/tasks/<uuid>` link often points into
 * another project; changing one (`edit`) stays inside this project, and a chat
 * elsewhere answers `not_found` there. `forbidden` only ever means "you can see
 * it but not change it".
 *
 * Access is the chat page's own rule for every kind (`canOpenChat` /
 * `canEditChat`): people chats — DMs, group chats and their agent threads — also
 * carry `source = 'agent'`, and they open only to their members, never on
 * project access alone.
 */
async function resolveTarget(
  pool: PgPool,
  ctx: ProjectChatsContext,
  chatId: string,
  capability: "view" | "edit",
): Promise<TargetResolution> {
  if (!isValidUUID(chatId)) return { ok: false, status: "not_found" };
  const result = await pool.query<{
    id: string;
    kind: string;
    parent_task_id: string | null;
    title: string | null;
    created_by: string | null;
    team_id: string | null;
    project_id: string | null;
    archived: boolean;
  }>(
    `SELECT id, kind, parent_task_id, title, created_by, team_id, project_id, archived_at IS NOT NULL AS archived
       FROM tasks WHERE id = $1 AND source = 'agent'`,
    [chatId],
  );
  const row = result.rows[0];
  if (!row) return { ok: false, status: "not_found" };
  if (capability === "edit" && row.project_id !== ctx.projectId) return { ok: false, status: "not_found" };
  const seed = {
    id: row.id,
    kind: row.kind,
    projectId: row.project_id,
    teamId: row.team_id,
    createdBy: row.created_by,
    parentTaskId: row.parent_task_id,
  };
  if (!(await canOpenChat(pool, seed, ctx.actor))) return { ok: false, status: "not_found" };
  if (capability === "edit" && !(await canEditChat(pool, seed, ctx.actor))) {
    return { ok: false, status: "forbidden" };
  }
  return { ok: true, chat: { ...row, title: row.title?.trim() || "Untitled chat" } };
}

interface ReadChatMessage {
  role: "user" | "assistant";
  author?: string;
  posted_from_chat?: string;
  text: string;
  created_at: string;
}

export async function readProjectChat(
  pool: PgPool,
  ctx: ProjectChatsContext,
  input: { chatId: string; limit?: number; before?: string },
): Promise<
  | {
      status: "ok";
      chat_id: string;
      title: string;
      activity: ProjectChatActivity;
      messages: ReadChatMessage[];
      next_before: string | null;
    }
  | { status: "not_found" }
> {
  const target = await resolveTarget(pool, ctx, input.chatId, "view");
  if (!target.ok) return { status: "not_found" };
  const limit = clampInt(input.limit, 1, PROJECT_CHATS_READ_MAX, 20);
  const params: unknown[] = [target.chat.id];
  let beforeClause = "";
  const before = parseReadCursor(input.before);
  if (before) {
    params.push(before.sessionCreatedAt, before.sessionId, before.seq);
    beforeClause = `AND (s.created_at, s.id, am.seq) < ($2::timestamptz, $3::uuid, $4::int)`;
  }
  params.push(limit + 1);
  const result = await pool.query<{
    session_id: string;
    session_cursor_at: string;
    seq: number;
    role: "user" | "assistant";
    text: string;
    author_name: string | null;
    posted_from: string | null;
    created_at: Date;
  }>(
    `SELECT s.id AS session_id, s.created_at::text AS session_cursor_at, am.seq, am.role,
            LEFT(am.content->>'text', ${READ_TEXT_CHARS}) AS text,
            am.content->'author'->>'name' AS author_name,
            am.content->'agentPost'->>'sourceTitle' AS posted_from,
            am.created_at
       FROM agent_sessions s JOIN agent_messages am ON am.session_id = s.id
      WHERE s.task_id = $1 AND ${readableAgentMessagePredicateSql("am")}
        AND am.role IN ('user', 'assistant') AND am.parent_id IS NULL AND am.subagent_id IS NULL
        AND jsonb_typeof(am.content) = 'object' AND am.content->>'role' = am.role
        AND NOT ${projectChatDeliveryInputSql("am")}
        ${beforeClause}
      ORDER BY s.created_at DESC, s.id DESC, am.seq DESC
      LIMIT $${params.length}`,
    params,
  );
  const page = result.rows.slice(0, limit);
  const oldest = page.at(-1);
  const session = await pool.query<{ status: string; delivery_pending: boolean }>(currentSessionActivitySql("$1"), [
    target.chat.id,
  ]);
  return {
    status: "ok",
    chat_id: target.chat.id,
    title: target.chat.title,
    activity: chatActivity(session.rows[0]?.status, session.rows[0]?.delivery_pending === true),
    messages: page.reverse().map((row) => ({
      role: row.role,
      ...(row.role === "user" && row.author_name?.trim() ? { author: row.author_name.trim() } : {}),
      ...(row.posted_from ? { posted_from_chat: row.posted_from } : {}),
      text: row.text,
      created_at: new Date(row.created_at).toISOString(),
    })),
    next_before:
      result.rows.length > limit && oldest ? `${oldest.session_cursor_at}|${oldest.session_id}|${oldest.seq}` : null,
  };
}

type ArchiveOutcome =
  | "archived"
  | "already_archived"
  | "forbidden"
  | "not_found"
  | "refused_current_chat"
  | "marketplace_unavailable";

const log = createLogger("project-chats");

/** The Marketplace as a task's connection seat, from this worker's config; null where none is configured. */
function configuredHumanArchive(): OperatorHumanArchive {
  const config = loadMarketplaceConfig();
  return createOperatorHumanArchive(config ? (seat) => createMarketplaceProvider(config, seat) : null);
}

/**
 * A person's task (talent, match or teammate) archives on both sides, chat, work item and linked
 * Marketplace task, as every other entry point does; an agent's chat keeps the plain stamp.
 */
export async function archiveProjectChats(
  pool: PgPool,
  ctx: ProjectChatsContext,
  chatIds: readonly string[],
  humanArchive: OperatorHumanArchive = configuredHumanArchive(),
): Promise<Array<{ chat_id: string; title?: string; status: ArchiveOutcome }>> {
  const out: Array<{ chat_id: string; title?: string; status: ArchiveOutcome }> = [];
  for (const chatId of [...new Set(chatIds)].slice(0, PROJECT_CHATS_ARCHIVE_MAX)) {
    if (chatId === ctx.taskId) {
      out.push({ chat_id: chatId, status: "refused_current_chat" });
      continue;
    }
    const target = await resolveTarget(pool, ctx, chatId, "edit");
    if (!target.ok) {
      out.push({ chat_id: chatId, status: target.status });
      continue;
    }
    if (target.chat.archived) {
      out.push({ chat_id: chatId, title: target.chat.title, status: "already_archived" });
      continue;
    }
    const plan = await humanArchive.plan(pool, chatId);
    if (!plan) {
      await markTaskArchived(pool, chatId);
      out.push({ chat_id: chatId, title: target.chat.title, status: "archived" });
      continue;
    }
    // The work item can live in another project (a tracked chat): the actor must edit it there too.
    if (plan.workItemProjectId && plan.workItemProjectId !== ctx.projectId) {
      const access = await authorizeProjectForActor(pool, plan.workItemProjectId, ctx.actor);
      if (!accessRoleAllows(access, "edit")) {
        out.push({ chat_id: chatId, status: "forbidden" });
        continue;
      }
    }
    // Never half-archive: with no way to reach the Marketplace, nothing changes on either side.
    const archived =
      !humanArchive.blocker(plan) &&
      (await transaction(pool, (db) => humanArchive.apply(db, ctx.actor.userId, plan, true)).then(
        () => true,
        (error: unknown) => {
          log.warn("person's task archive failed", { chat_id: chatId, error: String(error) });
          return false;
        },
      ));
    out.push({ chat_id: chatId, title: target.chat.title, status: archived ? "archived" : "marketplace_unavailable" });
  }
  return out;
}

type RenameOutcome =
  | { status: "renamed"; chat_id: string; title: string }
  | { status: "invalid_title" | "locked" | "not_found" | "forbidden" };

/**
 * Rename the CURRENT chat (e.g. after the agent opened a pull request), never
 * another one. A title the user set themselves (`title_locked`) is never
 * replaced. The new title must already fit the short-title limits — the agent
 * shortens by meaning instead of getting a mechanical cut — and stays unlocked:
 * the user can still rename it, and the auto-title recheck (title-updater.ts)
 * keeps it unless the conversation moves to a different topic.
 */
export async function renameCurrentChat(
  pool: PgPool,
  ctx: ProjectChatsContext,
  rawTitle: string,
): Promise<RenameOutcome> {
  // Stored exactly as the auto-titler would keep it, so its next run sees a settled short title.
  const title = cleanTitle(rawTitle);
  if (!title || sanitizeTitle(title) !== title) return { status: "invalid_title" };
  const target = await resolveTarget(pool, ctx, ctx.taskId, "edit");
  if (!target.ok) return { status: target.status };
  const updated = await withWorkItemTransaction(pool, async (db) => {
    const result = await db.query(
      `UPDATE tasks SET title = $1, updated_at = now() WHERE id = $2 AND title_locked = false RETURNING id`,
      [title, ctx.taskId],
    );
    if (result.rows.length) await syncLegacyTaskWorkItem(db, ctx.taskId, ctx.actor.userId);
    return result;
  });
  if (updated.rows.length === 0) return { status: "locked" };
  return { status: "renamed", chat_id: ctx.taskId, title };
}

type PostOutcome =
  | { status: "posted"; chat_id: string; title: string; envelope: AgentEventEnvelope }
  | {
      status:
        | "not_found"
        | "forbidden"
        | "refused_current_chat"
        | "refused_recursive_delivery"
        | "busy"
        | "archived"
        | "on_hold"
        | "write_limit";
    }
  | { status: "queued"; chat_id: string; title: string }
  | { status: "model_not_allowed"; message: string };

/** A queued post whose turn has not started after this is given up. */
const HELD_POST_MAX_AGE_SQL = "interval '24 hours'";
const HELD_POSTS_BATCH = 50;
/** A queued post with no note after this long lost its queue job; it is queued again. */
const HELD_POST_REQUEUE_AFTER_SQL = "interval '2 minutes'";

/**
 * Writes this turn already made, from what it persisted — safe across stateless
 * broker requests: its notes, created chats, and queued posts whose note the
 * worker has not written yet. Notes only ever land in this project after the turn's own
 * message, so the scan stays on this project's sessions and recent rows.
 */
async function turnWriteCount(db: Pick<PgPool, "query">, ctx: ProjectChatsContext): Promise<number> {
  const result = await db.query<{ count: string }>(
    `SELECT ((SELECT COUNT(*)
                FROM (SELECT * FROM tasks t WHERE ${legacyTaskKindSql("t")}) t
                JOIN agent_sessions s ON s.task_id = t.id
                JOIN agent_messages am ON am.session_id = s.id
               WHERE t.project_id = $1 AND am.message_type = 'message' AND am.role = 'assistant'
                 AND am.created_at >= $2 AND am.content->'agentPost'->>'sourceMessageId' = $3)
           + (SELECT COUNT(*) FROM project_chat_held_posts h
               WHERE h.source_message_id = $3::uuid AND NOT ${HELD_POST_NOTE_EXISTS_SQL}))::text AS count`,
    [ctx.projectId, ctx.messageCreatedAt, ctx.messageId],
  );
  return Number(result.rows[0]?.count ?? 0);
}

function agentPostSource(ctx: ProjectChatsContext, destinationTurnId?: string): AgentPostPayload {
  return {
    sourceTaskId: ctx.taskId,
    sourceTitle: ctx.taskTitle.slice(0, 200),
    sourceMessageId: ctx.messageId,
    ...(destinationTurnId ? { destinationTurnId } : {}),
    requestedBy: { id: ctx.actor.userId ?? "", name: ctx.actorName },
  };
}

export type CreateSessionForChat = (input: { taskId: string; provider: AgentProviderId }) => Promise<{ id: string }>;

/** Advisory-lock key that serializes one turn's writes, so its cap holds under parallel tool calls. */
const TURN_WRITE_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('project-chats-writes:' || $1::text, 0))`;

/**
 * Append one labeled note to an idle chat. The session row is locked and its
 * status checked in the same transaction that takes the next sequence number,
 * so a turn can neither start under the note nor lose a message to it. The
 * same transaction first takes the turn's write lock and counts what the turn
 * already wrote, so parallel calls of one turn cannot together pass the cap.
 * The target's provider session is cleared — exactly what compaction does — so
 * its next turn is rebuilt from the transcript and includes the note. The
 * session's Stop count read under the same lock is saved on the note and goes
 * with the queued turn, so a Stop pressed before the note does not cancel it
 * and one pressed after does (`decideQueuedDelivery`). A post is judged on the
 * locked row too (`judge`), and that row's route is returned so the caller can
 * pin the note's turn to the model it judged: a turn claimed before this lock or
 * after this commit cannot slip a different model under it.
 */
async function appendAgentNote(
  pool: PgPool,
  ctx: ProjectChatsContext,
  input: {
    taskId: string;
    text: string;
    createSession: CreateSessionForChat;
    provider: AgentProviderId;
    destinationTurnId?: string;
    /** The team this post is admitted against; recorded on the note so a re-delivery bills it. */
    payerTeamId?: string | null;
    /** A new chat's chosen model, kept as the session's requested model for the composer. */
    requestedModel?: string | null;
    requestedEffort?: MessagePayload["requestedEffort"] | null;
    /** Why the locked session's route may not run this note's turn, or null when it may. */
    judge?: (db: Pick<PgPool, "query">, route: PostRoute) => Promise<string | null>;
  },
): Promise<
  | { envelope: AgentEventEnvelope; acceptedAtStopGeneration: number; route: PostRoute }
  | { refusal: string }
  | "busy"
  | "on_hold"
  | "write_limit"
> {
  let sessionId = (
    await pool.query<{ id: string }>(
      `SELECT id FROM agent_sessions WHERE task_id = $1 AND status <> 'archived' ORDER BY created_at DESC LIMIT 1`,
      [input.taskId],
    )
  ).rows[0]?.id;
  if (!sessionId) {
    // Judge the session about to be made before making it, so a refused post leaves nothing behind.
    // This runs ahead of the hold check below, which is safe: a held task always has a session,
    // because the billing hold saves its first message into one (`agent-turn-billing-hold.ts`).
    const refusal = await input.judge?.(pool, { provider: input.provider, requested_model: null });
    if (refusal) return { refusal };
    sessionId = (await input.createSession({ taskId: input.taskId, provider: input.provider })).id;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(TURN_WRITE_LOCK_SQL, [ctx.messageId]);
    if ((await turnWriteCount(client, ctx)) >= PROJECT_CHATS_WRITES_PER_TURN) {
      await client.query("ROLLBACK");
      return "write_limit";
    }
    // A chat waiting for a plan starts only through "Start task" (`agent/task-billing-hold.ts`).
    // Task before session, the order every turn claim locks in.
    const task = await client.query<{ hold_reason: string | null }>(
      `SELECT hold_reason FROM tasks WHERE id = $1 FOR UPDATE`,
      [input.taskId],
    );
    if (task.rows[0]?.hold_reason != null) {
      await client.query("ROLLBACK");
      return "on_hold";
    }
    const locked = await client.query<PostRoute & { status: string; provider_options: Record<string, unknown> | null }>(
      `SELECT status, provider_options, provider, requested_model
         FROM agent_sessions WHERE id = $1 AND task_id = $2 FOR UPDATE`,
      [sessionId, input.taskId],
    );
    const row = locked.rows[0];
    if (!row || row.status === "archived" || TARGET_BUSY_STATUSES.has(row.status)) {
      await client.query("ROLLBACK");
      return "busy";
    }
    const route: PostRoute = { provider: row.provider, requested_model: row.requested_model };
    const refusal = input.judge ? await input.judge(client, route) : null;
    if (refusal) {
      await client.query("ROLLBACK");
      return { refusal };
    }
    const acceptedAtStopGeneration = agentSessionStopGeneration({
      provider_options: row.provider_options ?? {},
    });
    const content: MessagePayload = {
      type: "message",
      role: "assistant",
      text: input.text,
      agentPost: {
        ...agentPostSource(ctx, input.destinationTurnId),
        ...(input.destinationTurnId ? { acceptedAtStopGeneration } : {}),
        ...(input.payerTeamId ? { payerTeamId: input.payerTeamId } : {}),
      },
      ...(input.requestedEffort ? { requestedEffort: input.requestedEffort } : {}),
    };
    const envelope: AgentEventEnvelope = {
      id: randomUUID(),
      session_id: sessionId,
      seq: 0,
      role: "assistant",
      message_type: "message",
      content,
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    };
    const inserted = await client.query<{ seq: number }>(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at)
       SELECT $1, $2, COALESCE(MAX(seq), 0) + 1, 'assistant', 'message', $3::jsonb, NULL, NULL, $4
         FROM agent_messages WHERE session_id = $2
       RETURNING seq`,
      [envelope.id, sessionId, JSON.stringify(content), envelope.created_at],
    );
    envelope.seq = Number(inserted.rows[0]?.seq);
    await client.query(
      `UPDATE agent_sessions
          SET provider_session_id = NULL, last_message_at = $2, updated_at = now(),
              requested_model = COALESCE($3, requested_model)
        WHERE id = $1`,
      [sessionId, envelope.created_at, input.requestedModel ?? null],
    );
    await client.query(`UPDATE tasks SET updated_at = now() WHERE id = $1`, [input.taskId]);
    await client.query("COMMIT");
    return { envelope, acceptedAtStopGeneration, route };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function postToProjectChat(
  pool: PgPool,
  ctx: ProjectChatsContext,
  input: {
    chatId: string;
    text: string;
    createSession: CreateSessionForChat;
    queue?: ProjectChatsTurnQueue;
  },
): Promise<PostOutcome> {
  if (input.chatId === ctx.taskId) return { status: "refused_current_chat" };
  if (ctx.projectChatDeliveryDepth > 0) return { status: "refused_recursive_delivery" };
  const target = await resolveTarget(pool, ctx, input.chatId, "edit");
  if (!target.ok) return { status: target.status };
  if (target.chat.archived) return { status: "archived" };
  const text = input.text.slice(0, PROJECT_CHATS_TEXT_MAX);
  const destinationTurnId = input.queue ? randomUUID() : undefined;
  // Early, unlocked refusal; appendAgentNote re-counts under the turn's lock.
  if ((await turnWriteCount(pool, ctx)) >= PROJECT_CHATS_WRITES_PER_TURN) return { status: "write_limit" };
  const payerTeamId = await resolveTurnPayerTeamId(
    pool,
    { taskId: target.chat.id, teamId: target.chat.team_id },
    ctx.actor.userId,
  );
  const appended = await appendAgentNote(pool, ctx, {
    taskId: target.chat.id,
    text,
    createSession: input.createSession,
    provider: ctx.provider,
    payerTeamId,
    ...(destinationTurnId ? { destinationTurnId } : {}),
    judge: (db, route) => postRouteRefusal(db, ctx, target.chat, text, route),
  });
  // A busy chat cannot take the note now: queue the post behind its current turn.
  // It is judged now and again when its turn starts (`queuedProjectChatPostAllowed`).
  if (appended === "busy" && input.queue) {
    const refusal = await postTurnRefusal(pool, ctx, target.chat, text);
    if (refusal) return { status: "model_not_allowed", message: refusal };
    return queueBehindTurn(pool, ctx, {
      taskId: target.chat.id,
      teamId: target.chat.team_id,
      title: target.chat.title,
      text,
      queue: input.queue,
    });
  }
  if (appended === "busy" || appended === "on_hold" || appended === "write_limit") return { status: appended };
  if ("refusal" in appended) return { status: "model_not_allowed", message: appended.refusal };
  const { envelope } = appended;
  if (input.queue) {
    if (!destinationTurnId) throw new Error("project chat destination turn id is missing");
    // The team the post was admitted against, carried on the job: the worker bills it even if
    // memberships change before pickup.
    await input.queue.enqueueAgentTurn({
      sessionId: envelope.session_id,
      taskId: target.chat.id,
      messageId: destinationTurnId,
      queuedUserMessage: text,
      queuedUserAuthor: deliveryAuthor(ctx),
      // The person who asked sends the post's turn, and pays for it like any turn they send there.
      actorUserId: ctx.actor.userId,
      ...(payerTeamId ? { payerTeamId } : {}),
      projectChatDeliveryDepth: 1,
      acceptedAtStopGeneration: appended.acceptedAtStopGeneration,
      ...mediaPolicyField(ctx.studioMediaPolicy),
      // The model judged under the lock, so a turn claimed before pickup cannot change it.
      model: appended.route.requested_model ?? DEFAULT_MODEL_BY_PROVIDER[appended.route.provider],
    });
  }
  return { status: "posted", chat_id: target.chat.id, title: target.chat.title, envelope };
}

/**
 * Why a post queued behind a busy `chat` may not start a turn there, judged on the
 * model that chat runs now, when it is queued; at pickup it is judged again on
 * the job's own session (`queuedProjectChatPostAllowed`), since the chat's model
 * can change while the post waits. A post written straight into an idle chat is
 * judged on the locked row instead (`appendAgentNote`).
 */
async function postTurnRefusal(
  pool: PgPool,
  ctx: ProjectChatsContext,
  chat: { id: string; team_id: string | null },
  text: string,
): Promise<string | null> {
  const route = await pool.query<PostRoute>(
    `SELECT provider, requested_model FROM agent_sessions
      WHERE task_id = $1 AND status <> 'archived' ORDER BY created_at DESC LIMIT 1`,
    [chat.id],
  );
  return postRouteRefusal(pool, ctx, chat, text, route.rows[0]);
}

/** The session route a post's turn would run on. */
export type PostRoute = { provider: AgentProviderId; requested_model: string | null };

/** Judged under the team the requester pays with in the target chat (`turn_payer_team_id`). */
async function postRouteRefusal(
  db: Pick<PgPool, "query">,
  ctx: ProjectChatsContext,
  chat: { id: string; team_id: string | null },
  text: string,
  route: PostRoute | undefined,
): Promise<string | null> {
  return postedTurnModelRefusal(db, {
    teamId: await resolveTurnPayerTeamId(db, { taskId: chat.id, teamId: chat.team_id }, ctx.actor.userId),
    actorUserId: ctx.actor.userId,
    provider: route?.provider ?? ctx.provider,
    model: route?.requested_model ?? null,
    text,
  });
}

function deliveryAuthor(ctx: ProjectChatsContext) {
  return { id: ctx.actor.userId, email: ctx.actor.email, name: ctx.actorName, avatarUrl: null };
}

/**
 * A post into a busy chat, queued at once behind that chat's current turn — the
 * lane a person's message takes while the agent works. The worker writes the
 * labeled note and the turn's input row when it starts that turn
 * (`persistQueuedUserMessage`). The row recorded here, under the turn's write
 * lock and cap, keeps the post counted and lets the reconciler queue it again
 * if the queue job is lost before the note is written.
 */
async function queueBehindTurn(
  pool: PgPool,
  ctx: ProjectChatsContext,
  input: { taskId: string; teamId: string | null; title: string; text: string; queue: ProjectChatsTurnQueue },
): Promise<PostOutcome> {
  const id = randomUUID();
  // Decided once, when the post is held: a later re-delivery bills this team, not today's rule.
  const payerTeamId = await resolveTurnPayerTeamId(
    pool,
    { taskId: input.taskId, teamId: input.teamId },
    ctx.actor.userId,
  );
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(TURN_WRITE_LOCK_SQL, [ctx.messageId]);
    if ((await turnWriteCount(client, ctx)) >= PROJECT_CHATS_WRITES_PER_TURN) {
      await client.query("ROLLBACK");
      return { status: "write_limit" };
    }
    await client.query(
      `INSERT INTO project_chat_held_posts (id, source_task_id, source_message_id, target_task_id, text, payer_team_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, ctx.taskId, ctx.messageId, input.taskId, input.text, payerTeamId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  // After commit: a failed enqueue leaves the row for the reconciler to queue again.
  await enqueueQueuedPost(pool, ctx, input.queue, { id, taskId: input.taskId, text: input.text, payerTeamId }).catch(
    () => {},
  );
  return { status: "queued", chat_id: input.taskId, title: input.title };
}

async function enqueueQueuedPost(
  pool: PgPool,
  ctx: ProjectChatsContext,
  queue: ProjectChatsTurnQueue,
  post: { id: string; taskId: string; text: string; payerTeamId: string | null },
): Promise<boolean> {
  const session = await pool.query<{ id: string }>(
    `SELECT id FROM agent_sessions WHERE task_id = $1 AND status <> 'archived' ORDER BY created_at DESC LIMIT 1`,
    [post.taskId],
  );
  const sessionId = session.rows[0]?.id;
  if (!sessionId) return false;
  await queue.enqueueAgentTurn({
    sessionId,
    taskId: post.taskId,
    messageId: post.id,
    queuedUserMessage: post.text,
    queuedUserAuthor: deliveryAuthor(ctx),
    actorUserId: ctx.actor.userId,
    ...(post.payerTeamId ? { payerTeamId: post.payerTeamId } : {}),
    queuedAgentPost: agentPostSource(ctx, post.id),
    projectChatDeliveryDepth: 1,
    ...mediaPolicyField(ctx.studioMediaPolicy),
  });
  return true;
}

/**
 * Whether a post queued behind a busy chat's turn may still run when the worker
 * picks it up: the person who asked is still the enabled, human author of the
 * source turn, and can still edit the target chat, which is still in the
 * project and not archived, and may run the route of the session the job runs —
 * `route` is that session as the worker loaded it to run the turn, not the chat's
 * newest session. A post that may not run loses its record.
 */
export async function queuedProjectChatPostAllowed(
  pool: PgPool,
  input: { targetTaskId: string; messageId: string; queuedAgentPost: unknown; text: string; route: PostRoute },
): Promise<boolean> {
  const agentPost = parseQueuedAgentPost(input.queuedAgentPost, input.messageId);
  const ctx = agentPost
    ? await resolveProjectChatsContext(pool, { taskId: agentPost.sourceTaskId, messageId: agentPost.sourceMessageId })
    : null;
  const target =
    ctx && ctx.projectChatDeliveryDepth === 0 ? await resolveTarget(pool, ctx, input.targetTaskId, "edit") : null;
  if (
    ctx &&
    target?.ok &&
    !target.chat.archived &&
    !(await postRouteRefusal(pool, ctx, target.chat, input.text, input.route))
  ) {
    return true;
  }
  await pool.query(`DELETE FROM project_chat_held_posts WHERE id = $1`, [input.messageId]).catch(() => {});
  return false;
}

/**
 * Repair for posts queued behind a busy chat's turn. A post whose note the
 * worker has written is done and its row goes. One with no note after a couple
 * of minutes lost its queue job; it is queued again under the same id — the
 * queue keeps one job per id and the worker writes one note per id, so a repeat
 * never runs twice. The requester and their access are re-derived from the
 * source message first; a post that can no longer be sent, or that is a day
 * old, is dropped. Returns how many it queued again.
 */
export async function reconcileQueuedProjectChatPosts(
  pool: PgPool,
  deps: { queue: ProjectChatsTurnQueue },
): Promise<number> {
  await pool.query(
    `DELETE FROM project_chat_held_posts h
      WHERE h.created_at < now() - ${HELD_POST_MAX_AGE_SQL} OR ${HELD_POST_NOTE_EXISTS_SQL}`,
  );
  const stale = await pool.query<{
    id: string;
    source_task_id: string;
    source_message_id: string;
    target_task_id: string;
    text: string;
    payer_team_id: string | null;
  }>(
    `SELECT id, source_task_id, source_message_id, target_task_id, text, payer_team_id::text
       FROM project_chat_held_posts
      WHERE created_at < now() - ${HELD_POST_REQUEUE_AFTER_SQL}
      ORDER BY created_at LIMIT $1`,
    [HELD_POSTS_BATCH],
  );
  let requeued = 0;
  for (const row of stale.rows) {
    const ctx = await resolveProjectChatsContext(pool, {
      taskId: row.source_task_id,
      messageId: row.source_message_id,
    });
    const target = ctx ? await resolveTarget(pool, ctx, row.target_task_id, "edit") : null;
    if (!ctx || !target?.ok || target.chat.archived) {
      await pool.query(`DELETE FROM project_chat_held_posts WHERE id = $1`, [row.id]);
      continue;
    }
    if (
      await enqueueQueuedPost(pool, ctx, deps.queue, {
        id: row.id,
        taskId: row.target_task_id,
        text: row.text,
        payerTeamId: row.payer_team_id,
      })
    ) {
      requeued++;
    }
  }
  return requeued;
}

type CreateOutcome =
  | {
      status: "created";
      chat_id: string;
      title: string;
      agent: AgentProviderId;
      model: string | null;
      effort: string | null;
      envelope: AgentEventEnvelope;
    }
  | { status: "invalid_route"; reason: string }
  | { status: "forbidden" | "write_limit" };

/**
 * A new chat in this project, owned by the person who asked, holding the
 * agent's first note, and starting on the agent, model and effort the agent
 * chose (`project-chat-route.ts`). Project access is the `POST /tasks` rule:
 * the edit role, and the chat belongs to the project's team (who pays for and
 * sees it), even when a collaborator from another team asks. The task row is
 * removed again if its first note cannot be written.
 */
export async function createProjectChat(
  pool: PgPool,
  ctx: ProjectChatsContext,
  input: { title: string; text: string; route?: NewChatRouteRequest; createSession: CreateSessionForChat },
): Promise<CreateOutcome> {
  if (!ctx.actor.teamId || !ctx.actor.userId) return { status: "forbidden" };
  const access = await resolveProjectAccess(pool, ctx.projectId, ctx.actor);
  if (!access || !accessRoleAllows(access.role, "edit")) return { status: "forbidden" };
  const resolved = await resolveNewChatRoute(pool, {
    teamId: access.teamId,
    actorUserId: ctx.actor.userId,
    currentProvider: ctx.provider,
    request: input.route ?? {},
  });
  if (!resolved.ok) return { status: "invalid_route", reason: resolved.reason };
  const { route } = resolved;
  // Early, unlocked refusal; appendAgentNote re-counts under the turn's lock.
  if ((await turnWriteCount(pool, ctx)) >= PROJECT_CHATS_WRITES_PER_TURN) return { status: "write_limit" };
  const title = input.title.trim().slice(0, PROJECT_CHATS_TITLE_MAX) || "New chat";
  const created = await createTaskStore(pool).create({
    title,
    teamId: access.teamId,
    createdBy: ctx.actor.userId,
    projectId: ctx.projectId,
    description: input.text,
  });
  const chatId = created.id;
  try {
    const appended = await appendAgentNote(pool, ctx, {
      taskId: chatId,
      text: input.text.slice(0, PROJECT_CHATS_TEXT_MAX),
      createSession: input.createSession,
      provider: route.provider,
      requestedModel: route.model,
      requestedEffort: route.effort,
    });
    if (appended === "write_limit") {
      await deleteTaskAndPrimaryWorkItem(pool, chatId);
      return { status: "write_limit" };
    }
    if (appended === "busy" || appended === "on_hold") throw new Error("new chat session was not idle");
    // No judge is passed: the new chat's route was admitted by resolveNewChatRoute.
    if ("refusal" in appended) throw new Error("new chat note was refused without a judge");
    return {
      status: "created",
      chat_id: chatId,
      title,
      agent: route.provider,
      model: route.model,
      effort: route.effort,
      envelope: appended.envelope,
    };
  } catch (error) {
    await deleteTaskAndPrimaryWorkItem(pool, chatId).catch(() => {});
    throw error;
  }
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * Cursor timestamps are Postgres' own text form of the column (microsecond
 * precision), so a page boundary never drops or repeats a row the way a
 * millisecond JS Date would.
 */
const PG_TIMESTAMP_TEXT = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/;

function parseListCursor(raw: string | undefined): { updatedAt: string; id: string } | null {
  if (!raw) return null;
  const [updatedAt, id] = raw.split("|");
  if (!updatedAt || !id || !isValidUUID(id) || !PG_TIMESTAMP_TEXT.test(updatedAt)) return null;
  return { updatedAt, id };
}

function parseReadCursor(raw: string | undefined): { sessionCreatedAt: string; sessionId: string; seq: number } | null {
  if (!raw) return null;
  const [sessionCreatedAt, sessionId, seqText] = raw.split("|");
  const seq = Number(seqText);
  if (!sessionCreatedAt || !sessionId || !isValidUUID(sessionId) || !PG_TIMESTAMP_TEXT.test(sessionCreatedAt)) {
    return null;
  }
  return Number.isInteger(seq) && seq >= 0 ? { sessionCreatedAt, sessionId, seq } : null;
}
