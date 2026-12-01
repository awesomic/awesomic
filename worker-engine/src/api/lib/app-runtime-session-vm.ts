import type { Pool } from "pg";
import { isClaimedProjectWorkspace } from "@/agent/workspace.ts";
import { chatSessionVmName } from "@/sandbox/project-vm-name.ts";

/**
 * The Vercel VM an app-runtime session runs on, from durable state only: a
 * project-mode session on its project's shared VM (never stored in
 * `tasks.sandbox_name`), any other on its recorded chat VM. Null when the task
 * is gone or has no VM yet.
 */
export async function loadAppRuntimeSessionVm(
  db: Pick<Pool, "query">,
  session: { task_id: string; cwd_path: string },
): Promise<{ sandboxName: string; projectId: string | null } | null> {
  const task = await db.query<{ sandbox_name: string | null; project_id: string | null }>(
    `SELECT sandbox_name, project_id FROM tasks WHERE id = $1`,
    [session.task_id],
  );
  const row = task.rows[0];
  if (!row) return null;
  const projectId = row.project_id ?? null;
  const sandboxName = chatSessionVmName({
    taskId: session.task_id,
    projectId,
    projectMode: isClaimedProjectWorkspace(projectId, session.cwd_path),
    storedSandboxName: row.sandbox_name,
  });
  return sandboxName ? { sandboxName, projectId } : null;
}
