import { legacyTaskKindSql } from "@/projects/chat-access.ts";
import { dualWriteTaskWorkItem } from "@/tasks/work-item-dual-write.ts";
/**
 * POST /teammate-tasks — assign a task to a teammate.
 *
 * A person on the team, not the Marketplace, owns the work: no talent plan, no brief agent and
 * no turn runs. One transaction writes the task in the project (`tasks.assigned_to`, migration
 * 370) on Active, an idle session holding the request as the creator's first message (the same
 * seed a Trends copy leaves), the assignee's follow, and the creator's read receipt. The assignee
 * has no receipt, so the task reads unread for them on My tasks and in Recents until they open it.
 *
 * Access is widened only on purpose: an assignee who cannot edit the project is added to it as
 * an editor when the creator asks for that (`add_to_project`) and owns the project, in the same
 * transaction. Otherwise the creator is told to share it first. A person may assign a task to
 * themself, to keep it on their own list.
 *
 * After the commit the assignee is notified (`push/task-assignment-notifier.ts`); a failed
 * notification never fails the request.
 */

import type { PoolClient } from "pg";
import { serializeJsonbContent } from "@/agent/transcript-media.ts";
import { resolveWorkspacePathForTask } from "@/agent/workspace.ts";
import { type AgentMessageAttachmentInput, resolvePromptAttachments } from "@/api/lib/agent-message-attachments.ts";
import { type AgentMessageMentionHook, notifyUserMessageMentions } from "@/api/lib/agent-message-effects.ts";
import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import { optionalIdempotencyKey } from "@/api/middleware/idempotency.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import { authorFromContext } from "@/api/routes/agent-message.ts";
import { deriveTaskCreateId, deriveTaskTitleFromBrief } from "@/api/routes/tasks.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { recordTaskParticipant, setTaskFollowing } from "@/notifications/task-followers.ts";
import {
  accessRoleAllows,
  authorizeProjectForActor,
  recordProjectActivity,
  resolveProjectAccess,
} from "@/projects/collaboration.ts";
import type { TaskAssignmentNotifier } from "@/push/task-assignment-notifier.ts";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/shared/errors.ts";
import { isValidUUID } from "@/shared/validation.ts";

/** Same ceiling a chat message accepts; a request longer than this is not a task brief. */
export const TEAMMATE_TASK_BODY_MAX_LENGTH = 50_000;
/** Same ceiling a chat message accepts for attached files (`MAX_PROMPT_ATTACHMENTS`). */
export const TEAMMATE_TASK_MAX_ATTACHMENTS = 40;
/** A teammate task starts on Active: `review` is a person's Active column (`api/task-home-column.ts`). */
export const TEAMMATE_TASK_STATUS = "review";

export interface TeammateTaskInput {
  projectId: string;
  assigneeId: string;
  body: string;
  /** Share the project with an assignee who cannot edit it yet (the creator must own it). */
  addToProject?: boolean;
  /** Project files the request carries, shown on its first message as in any chat. */
  attachments?: AgentMessageAttachmentInput[];
}

/** Parses the snake_case wire body once, at the route boundary. */
export function parseTeammateTaskBody(raw: unknown): TeammateTaskInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError("Body must be a JSON object");
  const obj = raw as Record<string, unknown>;
  const fields: Record<string, string> = {};
  if (typeof obj.project_id !== "string" || !isValidUUID(obj.project_id)) fields.project_id = "must be a valid UUID";
  if (typeof obj.assignee_id !== "string" || !isValidUUID(obj.assignee_id)) fields.assignee_id = "must be a valid UUID";
  const body = typeof obj.body === "string" ? obj.body.trim() : "";
  if (!body) fields.body = "is required";
  else if (body.length > TEAMMATE_TASK_BODY_MAX_LENGTH)
    fields.body = `must be at most ${TEAMMATE_TASK_BODY_MAX_LENGTH} characters`;
  if (obj.add_to_project !== undefined && typeof obj.add_to_project !== "boolean") {
    fields.add_to_project = "must be a boolean";
  }
  const attachments: AgentMessageAttachmentInput[] = [];
  if (obj.attachments !== undefined) {
    if (!Array.isArray(obj.attachments)) fields.attachments = "must be an array";
    else if (obj.attachments.length > TEAMMATE_TASK_MAX_ATTACHMENTS)
      fields.attachments = `must be at most ${TEAMMATE_TASK_MAX_ATTACHMENTS}`;
    else {
      for (const raw of obj.attachments) {
        const item = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
        const type = item?.type;
        const fileId = item?.file_id;
        if ((type !== "file" && type !== "image") || typeof fileId !== "string" || !isValidUUID(fileId)) {
          fields.attachments = "each must be { type: file or image, file_id: UUID }";
          break;
        }
        attachments.push({ type, fileId });
      }
    }
  }
  if (Object.keys(fields).length > 0) throw new ValidationError("Invalid teammate task", fields);
  return {
    projectId: obj.project_id as string,
    assigneeId: obj.assignee_id as string,
    body,
    addToProject: obj.add_to_project === true,
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

interface AssigneeRow {
  id: string;
  name: string | null;
  user_role: string;
  team_role: string;
}

export interface TeammateTaskCreated {
  /** 201 for a new task, 200 for a replay of the same request. */
  status: 200 | 201;
  task_id: string;
  session_id: string | null;
  /** This request shared the project with the assignee (always false on a replay). */
  added_to_project: boolean;
  /** Who to notify once committed; null on a replay and when someone assigned themself. */
  notify: { assignee_id: string; task_title: string } | null;
  /** The seeded first message on a new task; null on a replay. Server-side only, never on the wire. */
  seed_message_id: string | null;
}

type TeammateTaskPool = Pick<PgPool, "connect">;

/**
 * Writes one teammate task. Every check reads inside the transaction that writes, and the
 * assignee's membership row is held for that write, so the assignee cannot leave the team
 * between the check and the task. The access checks are the repository's shared ones
 * (`resolveProjectAccess`, `authorizeProjectForActor`), read the way every project-scoped
 * write reads them, so the task's team is always the project's own team: no path in this
 * codebase moves a project to another team.
 */
export async function createTeammateTask(
  pool: TeammateTaskPool,
  ctx: AuthContext,
  input: TeammateTaskInput,
  idempotencyKey: string | null,
): Promise<TeammateTaskCreated> {
  if (!ctx.teamId) throw new NotFoundError("project", "not_found");
  const taskId = idempotencyKey ? deriveTaskCreateId(ctx.userId, idempotencyKey) : crypto.randomUUID();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await writeTeammateTask(client, ctx, input, taskId, false);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Starts an existing empty primary chat inside the caller's work-item transaction. Notify only after commit. */
export async function startTeammateTask(
  client: PoolClient,
  ctx: AuthContext,
  input: TeammateTaskInput,
  taskId: string,
): Promise<TeammateTaskCreated> {
  if (!ctx.teamId) throw new NotFoundError("project", "not_found");
  return writeTeammateTask(client, ctx, input, taskId, true);
}

async function writeTeammateTask(
  client: PoolClient,
  ctx: AuthContext,
  input: TeammateTaskInput,
  taskId: string,
  existingTask: boolean,
): Promise<TeammateTaskCreated> {
  const access = await resolveProjectAccess(client, input.projectId, ctx);
  // A denied project and a missing one answer the same 404.
  if (!access || access.role === "none") throw new NotFoundError("project", "not_found");
  if (!accessRoleAllows(access.role, "edit")) throw new ForbiddenError("You can only view this project");

  const assigneeResult = await client.query<AssigneeRow>(
    `SELECT u.id, u.name, u.role AS user_role, m.role AS team_role
         FROM memberships m
         JOIN users u ON u.id = m.user_id
        WHERE m.team_id = $1 AND m.user_id = $2
        FOR SHARE OF m`,
    [access.teamId, input.assigneeId],
  );
  const assignee = assigneeResult.rows[0];
  if (!assignee) throw new NotFoundError("teammate", "not_found");
  // The assignee works in the project, so they need to be able to edit it: already, or because the
  // project's owner shares it with them here.
  const assigneeRole = await authorizeProjectForActor(client, input.projectId, {
    userId: assignee.id,
    userRole: assignee.user_role,
    teamId: access.teamId,
    teamRole: assignee.team_role,
  });
  const shareWithAssignee = !accessRoleAllows(assigneeRole, "edit");
  if (shareWithAssignee && !(input.addToProject === true && access.role === "owner")) {
    throw new ConflictError(
      `${assignee.name ?? "This teammate"} can't work in this project yet. Share it with them or pick another project.`,
    );
  }

  // Files ride on the first message, checked like any chat's: this project's own, live and uploaded.
  const attachments = input.attachments?.length ? await resolveTeammateAttachments(client, ctx, input) : [];

  const title = deriveTaskTitleFromBrief(input.body);
  const inserted = await client.query<{ id: string }>(
    existingTask
      ? `UPDATE tasks SET assigned_to=$7,status=$3,project_id=$6,updated_at=now() WHERE id=$1 AND (project_id=$6 OR (project_id IS NULL AND EXISTS(SELECT 1 FROM projects p WHERE p.id=$6 AND p.team_id=$4 AND p.kind='inbox'))) AND team_id=$4
          AND ${legacyTaskKindSql("tasks")} AND status='draft' AND NOT EXISTS(SELECT 1 FROM agent_sessions WHERE task_id=$1)
          AND $2::text IS NOT NULL AND $5::uuid IS NOT NULL RETURNING id`
      : `INSERT INTO tasks (id, title, status, team_id, created_by, project_id, source, assigned_to)
       VALUES ($1, $2, $3, $4, $5, $6, 'agent', $7)
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
    [taskId, title, TEAMMATE_TASK_STATUS, access.teamId, ctx.userId, input.projectId, assignee.id],
  );
  if (!inserted.rows[0]) {
    // A retried request: answer with what the first one wrote, never a second task.
    const existing = await client.query<{
      created_by: string | null;
      project_id: string | null;
      assigned_to: string | null;
      session_id: string | null;
      first_text: string | null;
    }>(
      `SELECT t.created_by, t.project_id, t.assigned_to, seed.session_id, seed.first_text
           FROM (SELECT * FROM tasks t WHERE ${legacyTaskKindSql("t")}) t
           LEFT JOIN LATERAL (
             SELECT s.id AS session_id, m.content->>'text' AS first_text
               FROM agent_sessions s
               LEFT JOIN agent_messages m ON m.session_id = s.id AND m.seq = 1
              WHERE s.task_id = t.id
              ORDER BY s.created_at ASC
              LIMIT 1
           ) seed ON true
          WHERE t.id = $1`,
      [taskId],
    );
    const row = existing.rows[0];
    if (
      !row ||
      row.created_by !== ctx.userId ||
      row.project_id !== input.projectId ||
      row.assigned_to !== assignee.id ||
      row.first_text !== input.body
    ) {
      throw new ConflictError("Idempotency-Key was already used for a different task");
    }
    return {
      status: 200,
      task_id: taskId,
      session_id: row.session_id,
      added_to_project: false,
      notify: null,
      seed_message_id: null,
    };
  }
  if (shareWithAssignee) {
    // The same grant the project's Share dialog writes (`routes/projects.ts` addCollaborator).
    await client.query(
      `INSERT INTO project_collaborators (project_id, user_id, role, added_by)
         VALUES ($1, $2, 'editor', $3)
         ON CONFLICT (project_id, user_id)
         DO UPDATE SET role = EXCLUDED.role, added_by = EXCLUDED.added_by, source = 'manual', updated_at = NOW()`,
      [input.projectId, assignee.id, ctx.userId],
    );
    await recordProjectActivity(client as unknown as PgPool, {
      projectId: input.projectId,
      actorUserId: ctx.userId,
      entityKind: "share",
      entityId: input.projectId,
      action: "permission_changed",
      summary: "Granted editor access to teammate",
      metadata: { user_id: assignee.id, role: "editor", reason: "teammate_task" },
    });
  }
  await dualWriteTaskWorkItem(client, taskId, { description: input.body, createdVia: "teammate_assign" });
  if (existingTask)
    await client.query(
      "UPDATE work_items SET assignee_kind='person',assignee_user_id=$2,agent_provider=NULL,stage='needs_review' WHERE id=$1",
      [taskId, assignee.id],
    );
  const sessionId = crypto.randomUUID();
  const seedMessageId = crypto.randomUUID();
  const cwdPath = await resolveWorkspacePathForTask(client, taskId);
  await client.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
       VALUES ($1, $2, 'claude', $3, 'idle')`,
    [sessionId, taskId, cwdPath],
  );
  await client.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
       VALUES ($1, $2, 1, 'user', 'message', $3::jsonb, now())`,
    [
      seedMessageId,
      sessionId,
      serializeJsonbContent({
        type: "message",
        role: "user",
        text: input.body,
        author: authorFromContext(ctx),
        ...(attachments.length > 0 ? { attachments } : {}),
      }),
    ],
  );
  // The creator wrote the first line, so they follow as a participant (never over an Unfollow).
  await recordTaskParticipant(client, { userId: ctx.userId, taskId });
  // The assignee follows from the start, so the agent's replies in this chat reach them like any followed chat.
  await setTaskFollowing(client, { userId: assignee.id, taskId, following: true });
  // The creator wrote the only line, so it is read for them; `now()` is the message's own instant.
  await client.query(
    `INSERT INTO chat_read_receipts (user_id, task_id, last_read_activity_at, viewed_at)
       VALUES ($1, $2, now(), now())
       ON CONFLICT (user_id, task_id) DO NOTHING`,
    [ctx.userId, taskId],
  );
  return {
    status: 201,
    task_id: taskId,
    session_id: sessionId,
    added_to_project: shareWithAssignee,
    seed_message_id: seedMessageId,
    notify: assignee.id === ctx.userId ? null : { assignee_id: assignee.id, task_title: title ?? input.body },
  };
}

/**
 * A teammate task has no agent turn to project a staged chat upload, so its files must already
 * be uploaded to the project (the composer uploads them as project files before sending). The
 * shared resolver then checks they are this project's live files and shapes them for the chat.
 */
async function resolveTeammateAttachments(
  client: Pick<PoolClient, "query">,
  ctx: AuthContext,
  input: TeammateTaskInput,
) {
  const attachments = input.attachments ?? [];
  const staged = await client.query(
    `SELECT 1 FROM project_files
      WHERE id = ANY($1::uuid[]) AND project_id = $2 AND deleted_at IS NULL AND upload_status <> 'active'
        AND private_chat_id IS NULL
      LIMIT 1`,
    [attachments.map((attachment) => attachment.fileId), input.projectId],
  );
  if (staged.rows.length > 0) {
    throw new ValidationError("Attached files must finish uploading to the project first", {
      attachments: "file not uploaded",
    });
  }
  return resolvePromptAttachments(client as unknown as PgPool, {
    attachments,
    projectId: input.projectId,
    actorUserId: ctx.userId,
  });
}

export function createTeammateTaskHandler(
  pool: TeammateTaskPool,
  notifier?: Pick<TaskAssignmentNotifier, "notifyTaskAssigned">,
  onUserMessageMentions?: AgentMessageMentionHook,
) {
  return async function handleCreateTeammateTask(req: Request, ctx: AuthContext): Promise<Response> {
    const input = parseTeammateTaskBody(await readJsonBody(req));
    const { status, notify, seed_message_id, ...body } = await createTeammateTask(
      pool,
      ctx,
      input,
      optionalIdempotencyKey(req),
    );
    // After the commit, never inside it: the notifier schedules its own work and swallows its failures.
    if (notify) {
      notifier?.notifyTaskAssigned({
        taskId: body.task_id,
        assigneeId: notify.assignee_id,
        creatorName: ctx.name,
        taskTitle: notify.task_title,
      });
    }
    // The request is the creator's chat message: anyone else it tags follows and gets a push.
    if (seed_message_id) {
      notifyUserMessageMentions(onUserMessageMentions, {
        taskId: body.task_id,
        messageId: seed_message_id,
        authorUserId: ctx.userId,
        text: input.body,
        // The assignee already got the "assigned" push for this request.
        ...(notify ? { alreadyNotifiedUserIds: [notify.assignee_id] } : {}),
      });
    }
    return jsonResponse(body, status);
  };
}

export function createTeammateTaskRouteEntries(deps: {
  pool: PgPool;
  agentMessageMentionHook?: AgentMessageMentionHook;
  withAuth: (handler: AuthHandler) => (req: Request) => Promise<Response>;
  taskAssignmentNotifier?: Pick<TaskAssignmentNotifier, "notifyTaskAssigned">;
}): RouteEntry<AuthContext>[] {
  return [
    {
      id: "teammate-tasks.create",
      method: "POST",
      path: "/teammate-tasks",
      access: "auth",
      handler: withErrorHandler(
        deps.withAuth(createTeammateTaskHandler(deps.pool, deps.taskAssignmentNotifier, deps.agentMessageMentionHook)),
      ),
    },
  ];
}
