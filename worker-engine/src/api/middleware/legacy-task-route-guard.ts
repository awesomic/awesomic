import type { PgPool } from "@/db/pool.ts";
import { type ChatAccessSeed, canEditChat, canOpenChat, requireLegacyTaskKind } from "@/projects/chat-access.ts";
import { NotFoundError, WorkerError } from "@/shared/errors.ts";
import type { AuthContext } from "./auth.ts";

/** Reject chat-only kinds before legacy handlers run, including for administrators. */
export async function guardLegacyTaskRoute(
  pool: Pick<PgPool, "query">,
  req: Request,
  actor: AuthContext,
): Promise<void> {
  const path = new URL(req.url).pathname;
  const task = path.match(/^\/(?:agent\/)?tasks\/([0-9a-f-]{36})(?:\/(.*))?$/i);
  const session = path.match(/^\/(?:agent\/)?sessions\/([0-9a-f-]{36})(?:\/(.*))?$/i);
  const comment = path.match(/^\/(agent\/)?comments\/([0-9a-f-]{36})(?:\/.*)?$/i);
  const run = path.match(/^\/runs\/([0-9a-f-]{36})(?:\/.*)?$/i);
  if (!task && !session && !comment && !run) return;
  const match = task ?? session ?? run;
  const resourceId = comment ? comment[2] : match?.[1];
  if (!resourceId) return;
  const joinSql = session
    ? "JOIN agent_sessions legacy_session ON legacy_session.task_id=t.id"
    : run
      ? "JOIN runs legacy_run ON legacy_run.task_id=t.id"
      : comment
        ? comment[1]
          ? "JOIN agent_task_comments legacy_comment ON legacy_comment.task_id=t.id"
          : "JOIN runs legacy_run ON legacy_run.task_id=t.id JOIN comments legacy_comment ON legacy_comment.run_id=legacy_run.id"
        : "";
  const idSql = session ? "legacy_session.id" : comment ? "legacy_comment.id" : run ? "legacy_run.id" : "t.id";
  const result = await pool.query<ChatAccessSeed>(
    `SELECT t.id, t.kind, t.project_id AS "projectId", t.team_id AS "teamId",
            t.created_by AS "createdBy", t.parent_task_id AS "parentTaskId"
       FROM tasks t ${joinSql}
      WHERE ${idSql}=$1`,
    [resourceId],
  );
  const row = result.rows[0];
  if (!row || requireLegacyTaskKind(row)) return;
  const suffix = match?.[2] ?? "";
  // Receipts describe viewing, including for project viewers and retained DM history.
  if (task && /^(?:read|read-receipt|read-receipts)$/.test(suffix)) {
    if (!(await canOpenChat(pool, row, actor))) throw new NotFoundError("task", "not_found");
    return;
  }
  // Archive, move, delete, project changes and exports stay on the new chat routes.
  const threadRoute = session
    ? /^(?:messages|questions|checkpoints|checkpoint|files|file-shares|cwd|dev-server|artifacts|events|stop|retry|compact|apps)(?:\/|$)/.test(
        suffix,
      )
    : /^(?:session|conversation|read-receipt|read-receipts|notification-followers)(?:\/|$)/.test(suffix);
  if (!requireLegacyTaskKind(row, { allowThread: threadRoute })) throw new NotFoundError("task", "not_found");
  const allowed =
    req.method === "GET" || req.method === "HEAD"
      ? await canOpenChat(pool, row, actor)
      : await canEditChat(pool, row, actor);
  if (!allowed) {
    if (row.kind === "thread" && req.method !== "GET" && req.method !== "HEAD") {
      const code = (await canOpenChat(pool, row, actor)) ? "VIEW_ONLY" : "NOT_A_MEMBER";
      throw new WorkerError(
        code === "VIEW_ONLY" ? "You can only view this chat" : "You are not a member of this chat",
        code,
        403,
      );
    }
    throw new NotFoundError("task", "not_found");
  }
}

/** Body-based legacy agent-message endpoint has no task id in its URL. */
export async function guardLegacyAgentMessage(
  pool: Pick<PgPool, "query">,
  taskId: string,
  actor: AuthContext,
): Promise<void> {
  await guardLegacyTaskRoute(
    pool,
    new Request(`https://internal/agent/tasks/${taskId}/session`, { method: "POST" }),
    actor,
  );
}
