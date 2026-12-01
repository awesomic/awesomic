/**
 * GET /agent/tasks/:task_id/file-usage — list project files seeded into the v2
 * task workspace or backfilled from legacy run provenance.
 */

import type { AuthContext } from "@/api/middleware/auth.ts";
import { requireTaskViewer } from "@/api/middleware/require-owner.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";

export interface AgentFileUsageRow {
  task_id: string;
  session_id: string | null;
  source_run_id: string | null;
  source_usage_id: string | null;
  file_id: string;
  file_name: string;
  path: string | null;
  usage_type: "reused_asset" | "reference_only" | "content_source" | "brand_rule" | "edited";
  phase: string;
  role: string;
  recorded_at: Date;
}

const TASK_FILE_USAGE_RE = /^\/agent\/tasks\/([^/]+)\/file-usage$/i;

export function createAgentFileUsageHandler(pool: PgPool) {
  return async function handleAgentFileUsage(req: Request, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    const match = TASK_FILE_USAGE_RE.exec(url.pathname);
    const taskId = match?.[1];
    if (!taskId) throw new NotFoundError("Route", url.pathname);
    if (!isValidUUID(taskId)) {
      throw new ValidationError("task_id must be a valid UUID", { task_id: "must be a valid UUID" });
    }
    const sessionId = url.searchParams.get("session_id");
    if (sessionId && !isValidUUID(sessionId)) {
      throw new ValidationError("session_id must be a valid UUID", { session_id: "must be a valid UUID" });
    }

    await requireTaskViewer(pool, taskId, ctx);
    if (sessionId) await requireSessionBelongsToTask(pool, taskId, sessionId);

    const result = await pool.query<AgentFileUsageRow>(
      `SELECT
         afu.task_id,
         afu.session_id,
         afu.source_run_id,
         afu.source_usage_id,
         afu.file_id,
         pf.name AS file_name,
         afu.path,
         afu.usage_type,
         afu.phase,
         afu.role,
         afu.recorded_at
       FROM agent_file_usage afu
       JOIN project_files pf ON pf.id = afu.file_id
       WHERE afu.task_id = $1
         AND ($2::uuid IS NULL OR afu.session_id = $2::uuid)
       ORDER BY afu.recorded_at ASC, afu.id ASC`,
      [taskId, sessionId],
    );

    return jsonResponse(result.rows);
  };
}

async function requireSessionBelongsToTask(pool: PgPool, taskId: string, sessionId: string): Promise<void> {
  const result = await pool.query<{ task_id: string }>(`SELECT task_id FROM agent_sessions WHERE id = $1`, [sessionId]);
  const row = result.rows[0];
  if (!row) throw new NotFoundError("Session", sessionId);
  if (row.task_id !== taskId) {
    throw new ValidationError("session_id must belong to task_id", { session_id: "wrong task" });
  }
}
