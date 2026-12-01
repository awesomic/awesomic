import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { authorizeTaskAccess } from "@/projects/collaboration.ts";

export type AppCallStatus = "ok" | "failed";

export interface AppCallLogInput {
  connectionId: string;
  userId: string;
  toolkit: string;
  toolSlug: string;
  status: AppCallStatus;
  errorCode: string | null;
  durationMs: number;
  sessionId: string;
  projectId: string | null;
}

/** Metadata only. Call arguments, results and provider error text are deliberately absent. */
export async function insertAppCallLog(pool: PgPool, input: AppCallLogInput): Promise<void> {
  await pool.query(
    `INSERT INTO app_call_log
      (connection_id, user_id, toolkit, tool_slug, status, error_code, duration_ms, session_id, project_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      input.connectionId,
      input.userId,
      input.toolkit,
      input.toolSlug,
      input.status,
      input.errorCode?.slice(0, 64) ?? null,
      Math.max(0, Math.round(input.durationMs)),
      input.sessionId,
      input.projectId,
    ],
  );
}

export async function deleteAppCallLogOlderThan(pool: PgPool, days = 90): Promise<number> {
  const result = await pool.query(`DELETE FROM app_call_log WHERE created_at < NOW() - ($1::int * INTERVAL '1 day')`, [
    days,
  ]);
  return result.rowCount ?? 0;
}

export interface AppCallActivityItem {
  at: string;
  tool_slug: string;
  status: AppCallStatus;
  error_code: string | null;
  duration_ms: number | null;
  session_id: string | null;
  project_id: string | null;
  task_id: string | null;
}

interface AppCallActivityRow extends Omit<AppCallActivityItem, "task_id"> {
  candidate_task_id: string | null;
  task_created_by: string | null;
  task_team_id: string | null;
  task_project_id: string | null;
}

/** The chat link of each row, only for chats the viewer may open; at most `limit` distinct checks. */
async function accessibleActivityTaskIds(
  pool: PgPool,
  viewer: AuthContext,
  rows: AppCallActivityRow[],
): Promise<Set<string>> {
  const accessible = new Set<string>();
  const checked = new Set<string>();
  for (const row of rows) {
    const taskId = row.candidate_task_id;
    if (!taskId || checked.has(taskId)) continue;
    checked.add(taskId);
    const task = {
      id: taskId,
      createdBy: row.task_created_by,
      teamId: row.task_team_id,
      projectId: row.task_project_id,
    };
    if (await authorizeTaskAccess(pool, task, viewer)) accessible.add(taskId);
  }
  return accessible;
}

export async function listAppCallActivity(
  pool: PgPool,
  viewer: AuthContext,
  connectionId: string,
  limit: number,
): Promise<AppCallActivityItem[] | null> {
  const owned = await pool.query(`SELECT 1 FROM user_app_connections WHERE id = $1 AND user_id = $2`, [
    connectionId,
    viewer.userId,
  ]);
  if ((owned.rowCount ?? 0) === 0) return null;
  const result = await pool.query<AppCallActivityRow>(
    `SELECT log.created_at::text AS at, log.tool_slug, log.status, log.error_code, log.duration_ms,
            log.session_id::text, log.project_id::text, agent_session.task_id::text AS candidate_task_id,
            task.created_by::text AS task_created_by, task.team_id::text AS task_team_id,
            task.project_id::text AS task_project_id
       FROM app_call_log log
       LEFT JOIN agent_sessions agent_session ON agent_session.id = log.session_id
       LEFT JOIN tasks task ON task.id = agent_session.task_id
      WHERE log.connection_id = $1 AND log.user_id = $2
      ORDER BY log.created_at DESC, log.id DESC
      LIMIT $3`,
    [connectionId, viewer.userId, limit],
  );
  const accessibleTaskIds = await accessibleActivityTaskIds(pool, viewer, result.rows);
  return result.rows.map((row) => {
    const {
      candidate_task_id,
      task_created_by: _createdBy,
      task_team_id: _teamId,
      task_project_id: _projectId,
      ...item
    } = row;
    return {
      ...item,
      task_id: candidate_task_id && accessibleTaskIds.has(candidate_task_id) ? candidate_task_id : null,
    };
  });
}
