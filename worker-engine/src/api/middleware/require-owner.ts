/**
 * Ownership authorization helpers.
 * Verify that the authenticated user owns the resource (via task.created_by)
 * or is an admin.
 */

import type { PgPool } from "@/db/pool.ts";
import { canEditChat, canOpenChat } from "@/projects/chat-access.ts";
import { authorizeTaskAccess, type ProjectCapability } from "@/projects/collaboration.ts";
import { ForbiddenError, NotFoundError, WorkerError } from "@/shared/errors.ts";
import type { AuthContext } from "./auth.ts";

export interface TaskAccessRow {
  id: string;
  kind?: string;
  parent_task_id?: string | null;
  created_by: string | null;
  team_id: string | null;
  project_id: string | null;
}

/**
 * VIEW gate for a task's chat transcript + metadata on the unified project
 * access model (§37). Use for read-only surfaces (task GET, session GET, the
 * SSE transcript replay); mutating routes use the edit-level guards below.
 * Replaces the legacy owner-or-any-teammate check that ignored
 * project_collaborators + visibility and leaked private project transcripts to
 * every teammate (Bug B).
 */
export async function requireTaskViewer(pool: PgPool, taskId: string, ctx: AuthContext): Promise<void> {
  const row = await loadTaskAccessRow(pool, taskId);
  if (!row) throw new NotFoundError("Task", taskId);
  if (await requireThreadCapability(pool, row, ctx, "view")) return;
  if (!(await authorizeTaskAccess(pool, seedFromRow(row), ctx, "view"))) {
    throw new ForbiddenError("You do not have access to this task");
  }
}

/** Mutation gate for task-scoped actions on the unified project access model. */
export async function requireTaskEditor(pool: PgPool, taskId: string, ctx: AuthContext): Promise<void> {
  const row = await loadTaskAccessRow(pool, taskId);
  if (!row) throw new NotFoundError("Task", taskId);
  if (await requireThreadCapability(pool, row, ctx, "edit")) return;
  if (!(await authorizeTaskAccess(pool, seedFromRow(row), ctx, "edit"))) {
    throw new ForbiddenError("You do not have edit access to this task");
  }
}

export async function requireAgentSessionViewer(pool: PgPool, sessionId: string, ctx: AuthContext): Promise<void> {
  const result = await pool.query<TaskAccessRow>(
    `SELECT t.created_by, t.team_id, t.project_id, t.id, t.kind, t.parent_task_id
       FROM agent_sessions s
       JOIN tasks t ON t.id = s.task_id
      WHERE s.id = $1`,
    [sessionId],
  );
  const row = result.rows[0];
  if (!row) throw new NotFoundError("Session", sessionId);
  if (await requireThreadCapability(pool, row, ctx, "view")) return;
  if (!(await authorizeTaskAccess(pool, seedFromRow(row), ctx, "view"))) {
    throw new ForbiddenError("You do not have access to this agent session");
  }
}

/**
 * Mutation gate for an agent session on the unified project access model.
 * Unlike the legacy owner-or-teammate guard, this honors private-project
 * collaborators and requires an effective editor role.
 */
export async function requireAgentSessionEditor(pool: PgPool, sessionId: string, ctx: AuthContext): Promise<void> {
  const result = await pool.query<TaskAccessRow>(
    `SELECT t.created_by, t.team_id, t.project_id, t.id, t.kind, t.parent_task_id
       FROM agent_sessions s
       JOIN tasks t ON t.id = s.task_id
      WHERE s.id = $1`,
    [sessionId],
  );
  const row = result.rows[0];
  if (!row) throw new NotFoundError("Session", sessionId);
  if (await requireThreadCapability(pool, row, ctx, "edit")) return;
  if (!(await authorizeTaskAccess(pool, seedFromRow(row), ctx, "edit"))) {
    throw new ForbiddenError("You do not have edit access to this agent session");
  }
}

/** Conversation membership is mandatory even for project owners and platform admins. */
async function requireThreadCapability(
  pool: PgPool,
  row: TaskAccessRow,
  ctx: AuthContext,
  capability: ProjectCapability,
): Promise<boolean> {
  if (row.kind !== "thread") return false;
  const chat = { kind: row.kind, parentTaskId: row.parent_task_id ?? null, ...seedFromRow(row) };
  if (!(await canOpenChat(pool, chat, ctx)))
    throw new WorkerError("You are not a member of this chat", "NOT_A_MEMBER", 403);
  if (capability === "edit" && !(await canEditChat(pool, chat, ctx)))
    throw new WorkerError("You can only view this chat", "VIEW_ONLY", 403);
  return true;
}

/** The access inputs of one task, by id; the id is the one asked about. */
async function loadTaskAccessRow(pool: PgPool, taskId: string): Promise<TaskAccessRow | undefined> {
  const result = await pool.query<Omit<TaskAccessRow, "id">>(
    `SELECT created_by, team_id, project_id, kind, parent_task_id FROM tasks WHERE id = $1`,
    [taskId],
  );
  const row = result.rows[0];
  return row ? { ...row, id: taskId } : undefined;
}

function seedFromRow(row: TaskAccessRow) {
  return { id: row.id, createdBy: row.created_by, teamId: row.team_id, projectId: row.project_id };
}

/**
 * A legacy run follows its task's project access like a chat does: team
 * membership alone does not open a run in a private project.
 */
export async function requireRunAccess(
  pool: PgPool,
  runId: string,
  ctx: AuthContext,
  capability: ProjectCapability,
): Promise<void> {
  const result = await pool.query<TaskAccessRow>(
    `SELECT t.created_by, t.team_id, t.project_id, t.id FROM runs r JOIN tasks t ON t.id = r.task_id WHERE r.id = $1`,
    [runId],
  );
  const row = result.rows[0];
  if (!row) throw new NotFoundError("Run", runId);
  if (!(await authorizeTaskAccess(pool, seedFromRow(row), ctx, capability))) {
    throw new ForbiddenError("You do not have access to this generation");
  }
}

export async function requireTaskOwnerOrAdmin(pool: PgPool, taskId: string, ctx: AuthContext): Promise<void> {
  // Resolve the task BEFORE checking the admin shortcut so a non-existent
  // task surfaces 404, not the 500 that would otherwise come from an FK
  // violation downstream when admin-callers proceed to INSERT.
  const row = await loadTaskAccessRow(pool, taskId);
  if (!row) throw new NotFoundError("Task", taskId);
  await requireTeammateOrTaskEditor(pool, row, ctx, "You do not have access to this task");
}

/**
 * Mutation gate for an already-loaded task row: edit access on the unified
 * project model ({@link authorizeTaskAccess}). Team membership alone is not
 * enough — a teammate needs an editor role on the task's project; a task with
 * no project is the team inbox, which every teammate may edit.
 */
export async function requireTeammateOrTaskEditor(
  pool: PgPool,
  row: TaskAccessRow,
  ctx: AuthContext,
  message: string,
): Promise<void> {
  if (await requireThreadCapability(pool, row, ctx, "edit")) return;
  if (!(await authorizeTaskAccess(pool, seedFromRow(row), ctx, "edit"))) throw new ForbiddenError(message);
}

export async function requireArtifactRootOwnerOrAdmin(
  pool: PgPool,
  artifactRootId: string,
  ctx: AuthContext,
): Promise<void> {
  const taskResult = await pool.query<{ created_by: string | null; team_id: string | null }>(
    `SELECT created_by, team_id FROM tasks WHERE id = $1`,
    [artifactRootId],
  );
  const taskRow = taskResult.rows[0];
  if (taskRow) {
    requireOwnerOrTeammateOrAdmin(taskRow, ctx, "You do not have access to this artifact");
    return;
  }

  const runResult = await pool.query<{ created_by: string | null; team_id: string | null }>(
    `SELECT t.created_by, t.team_id
       FROM runs r
       JOIN tasks t ON t.id = r.task_id
      WHERE r.id = $1`,
    [artifactRootId],
  );
  const runRow = runResult.rows[0];
  if (!runRow) throw new NotFoundError("Artifact", artifactRootId);
  requireOwnerOrTeammateOrAdmin(runRow, ctx, "You do not have access to this artifact");
}

export async function requireArtifactRootViewer(pool: PgPool, artifactRootId: string, ctx: AuthContext): Promise<void> {
  const taskRow = await loadTaskAccessRow(pool, artifactRootId);
  if (taskRow) {
    if (await authorizeTaskAccess(pool, seedFromRow(taskRow), ctx, "view")) return;
    throw new ForbiddenError("You do not have access to this artifact");
  }

  const runResult = await pool.query<TaskAccessRow>(
    `SELECT t.created_by, t.team_id, t.project_id, t.id
       FROM runs r
       JOIN tasks t ON t.id = r.task_id
      WHERE r.id = $1`,
    [artifactRootId],
  );
  const runRow = runResult.rows[0];
  if (!runRow) throw new NotFoundError("Artifact", artifactRootId);
  if (!(await authorizeTaskAccess(pool, seedFromRow(runRow), ctx, "view"))) {
    throw new ForbiddenError("You do not have access to this artifact");
  }
}

export async function requireAgentSessionOwnerOrAdmin(
  pool: PgPool,
  sessionId: string,
  ctx: AuthContext,
): Promise<void> {
  const result = await pool.query<TaskAccessRow>(
    `SELECT t.created_by, t.team_id, t.project_id, t.id, t.kind, t.parent_task_id
       FROM agent_sessions s
       JOIN tasks t ON t.id = s.task_id
      WHERE s.id = $1`,
    [sessionId],
  );
  const row = result.rows[0];
  if (!row) throw new NotFoundError("Session", sessionId);
  await requireTeammateOrTaskEditor(pool, row, ctx, "You do not have access to this agent session");
}

function requireOwnerOrTeammateOrAdmin(
  row: { created_by: string | null; team_id: string | null },
  ctx: AuthContext,
  message: string,
): void {
  if (ctx.userRole === "admin") return;
  const isOwner = row.created_by === ctx.userId;
  const isTeammate = ctx.teamId != null && row.team_id === ctx.teamId;
  if (!isOwner && !isTeammate) throw new ForbiddenError(message);
}

export async function requireCommentOwnerOrAdmin(pool: PgPool, commentId: string, ctx: AuthContext): Promise<void> {
  if (ctx.userRole === "admin") return;
  const result = await pool.query<{ created_by: string | null; team_id: string | null }>(
    `SELECT t.created_by, t.team_id FROM comments c JOIN runs r ON r.id = c.run_id JOIN tasks t ON t.id = r.task_id WHERE c.id = $1`,
    [commentId],
  );
  const row = result.rows[0];
  if (!row) throw new NotFoundError("Comment", commentId);
  const isOwner = row.created_by === ctx.userId;
  const isTeammate = ctx.teamId != null && row.team_id === ctx.teamId;
  if (!isOwner && !isTeammate) throw new ForbiddenError("You do not have access to this generation");
}

/**
 * Loads a comment's authorship and requires the same task access as commenting:
 * viewing the chat. Authorship checks in the callers decide the rest, so a
 * viewer manages their own comments and a removed collaborator manages none.
 */
async function loadAgentCommentAuthz(
  pool: PgPool,
  commentId: string,
  ctx: AuthContext,
): Promise<{ author_id: string | null; created_by: string | null }> {
  const result = await pool.query<TaskAccessRow & { author_id: string | null }>(
    `SELECT c.author_id, t.created_by, t.team_id, t.project_id, t.id
       FROM agent_task_comments c
       JOIN tasks t ON t.id = c.task_id
      WHERE c.id = $1`,
    [commentId],
  );
  const row = result.rows[0];
  if (!row) throw new NotFoundError("Comment", commentId);
  if (!(await authorizeTaskAccess(pool, seedFromRow(row), ctx, "view"))) {
    throw new ForbiddenError("You do not have access to this task");
  }
  return row;
}

/**
 * Edit text / delete a v2 task comment: author + admin only. Legacy rows with no
 * resolved `author_id` fall back to the generation owner (task.created_by) so
 * un-attributed comments stay manageable. Teammates cannot edit or delete each
 * other's comments (tightened from the old task-owner-or-teammate check).
 */
export async function requireCommentEditor(pool: PgPool, commentId: string, ctx: AuthContext): Promise<void> {
  if (ctx.userRole === "admin") return;
  const row = await loadAgentCommentAuthz(pool, commentId, ctx);
  const isAuthor = row.author_id != null && row.author_id === ctx.userId;
  const isOwnerFallback = row.author_id == null && row.created_by === ctx.userId;
  if (!isAuthor && !isOwnerFallback) {
    throw new ForbiddenError("Only the comment author can edit or delete this comment");
  }
}

/**
 * Resolve / change status of a v2 task comment: author + generation owner
 * (task.created_by) + admin. Broader than edit/delete because resolving is a
 * workflow action the owner should also be able to take on a teammate's comment.
 */
export async function requireCommentResolver(pool: PgPool, commentId: string, ctx: AuthContext): Promise<void> {
  if (ctx.userRole === "admin") return;
  const row = await loadAgentCommentAuthz(pool, commentId, ctx);
  const isAuthor = row.author_id != null && row.author_id === ctx.userId;
  const isOwner = row.created_by === ctx.userId;
  if (!isAuthor && !isOwner) {
    throw new ForbiddenError("Only the comment author or generation owner can resolve this comment");
  }
}

async function loadAgentCommentsAuthz(
  pool: PgPool,
  commentIds: string[],
): Promise<Array<{ author_id: string | null; created_by: string | null }>> {
  const result = await pool.query<{ author_id: string | null; created_by: string | null }>(
    `SELECT c.author_id, t.created_by
       FROM agent_task_comments c
       JOIN tasks t ON t.id = c.task_id
      WHERE c.id = ANY($1::uuid[])`,
    [commentIds],
  );
  return result.rows;
}

/**
 * Batch form of requireCommentEditor — one query authorizes every id, avoiding
 * an N+1 in bulk ops. Existence is assumed pre-verified by the caller
 * (requireCommentsBelongToTask).
 */
export async function requireCommentsEditor(pool: PgPool, commentIds: string[], ctx: AuthContext): Promise<void> {
  if (ctx.userRole === "admin" || commentIds.length === 0) return;
  for (const row of await loadAgentCommentsAuthz(pool, commentIds)) {
    const isAuthor = row.author_id != null && row.author_id === ctx.userId;
    const isOwnerFallback = row.author_id == null && row.created_by === ctx.userId;
    if (!isAuthor && !isOwnerFallback) {
      throw new ForbiddenError("Only the comment author can edit or delete this comment");
    }
  }
}

/** Batch form of requireCommentResolver — one query authorizes every id. */
export async function requireCommentsResolver(pool: PgPool, commentIds: string[], ctx: AuthContext): Promise<void> {
  if (ctx.userRole === "admin" || commentIds.length === 0) return;
  for (const row of await loadAgentCommentsAuthz(pool, commentIds)) {
    const isAuthor = row.author_id != null && row.author_id === ctx.userId;
    const isOwner = row.created_by === ctx.userId;
    if (!isAuthor && !isOwner) {
      throw new ForbiddenError("Only the comment author or generation owner can resolve this comment");
    }
  }
}
