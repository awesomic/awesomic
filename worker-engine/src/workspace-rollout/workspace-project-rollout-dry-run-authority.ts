import type { PgPool } from "@/db/pool.ts";
import type { WorkspaceProjectRolloutAuthority } from "./workspace-project-rollout-dry-run.ts";

interface WorkspaceProjectRolloutAuthorityRow {
  project_id: string;
  workspace_model_enabled: boolean;
  observed_at: Date | string;
  task_id: string | null;
  task_created_at: Date | string | null;
  context_project_id: string | null;
  context_slug: string | null;
  session_id: string | null;
  session_status: string | null;
}

/**
 * Loads only the durable rows needed by the dry-run report. The final
 * clock_timestamp is the report's exact zero-in-flight observation point.
 */
export async function loadWorkspaceProjectRolloutAuthority(
  pool: Pick<PgPool, "query">,
  projectId: string,
): Promise<WorkspaceProjectRolloutAuthority> {
  const result = await pool.query<WorkspaceProjectRolloutAuthorityRow>(
    `SELECT p.id AS project_id,
            p.workspace_model_enabled,
            clock_timestamp() AS observed_at,
            t.id AS task_id,
            t.created_at AS task_created_at,
            c.project_id AS context_project_id,
            c.slug AS context_slug,
            s.id AS session_id,
            s.status AS session_status
       FROM projects p
       LEFT JOIN tasks t ON t.project_id = p.id
       LEFT JOIN task_chat_contexts c ON c.task_id = t.id
       LEFT JOIN agent_sessions s
         ON s.task_id = t.id
        AND s.status IN ('queued', 'running', 'awaiting_user', 'compacting')
      WHERE p.id = $1::uuid
      ORDER BY t.created_at ASC NULLS LAST, t.id ASC NULLS LAST, s.id ASC NULLS LAST`,
    [projectId],
  );
  const first = result.rows[0];
  if (!first) throw new Error(`project ${projectId} does not exist`);

  const tasks = new Map<string, WorkspaceProjectRolloutAuthority["tasks"][number]>();
  const inFlightSessions = new Map<string, WorkspaceProjectRolloutAuthority["inFlightSessions"][number]>();
  for (const row of result.rows) {
    if (row.project_id !== projectId) throw new Error("project rollout authority changed project identity");
    if (row.task_id !== null) {
      if (row.task_created_at === null) throw new Error(`task ${row.task_id} is missing durable creation authority`);
      if (row.context_project_id !== null && row.context_project_id !== projectId) {
        throw new Error(`task ${row.task_id} chat context belongs to a different project`);
      }
      tasks.set(row.task_id, {
        taskId: row.task_id,
        createdAt: toIso(row.task_created_at),
        contextSlug: row.context_slug,
      });
    }
    if (row.session_id !== null) {
      if (row.task_id === null || row.session_status === null) {
        throw new Error("in-flight session is missing durable task authority");
      }
      inFlightSessions.set(row.session_id, {
        sessionId: row.session_id,
        taskId: row.task_id,
        status: row.session_status,
      });
    }
  }

  return {
    projectId: first.project_id,
    workspaceModelEnabled: first.workspace_model_enabled,
    observedAt: toIso(first.observed_at),
    tasks: [...tasks.values()],
    inFlightSessions: [...inFlightSessions.values()],
  };
}

export function sameWorkspaceProjectRolloutAuthority(
  before: WorkspaceProjectRolloutAuthority,
  after: WorkspaceProjectRolloutAuthority,
): boolean {
  return (
    before.projectId === after.projectId &&
    before.workspaceModelEnabled === after.workspaceModelEnabled &&
    JSON.stringify(before.tasks) === JSON.stringify(after.tasks)
  );
}

function toIso(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error("project rollout authority contains an invalid timestamp");
  return date.toISOString();
}
