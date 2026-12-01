/**
 * GET /runs/:run_id/file-usage — list project files recorded as used by a run.
 *
 * The write side is `record_project_file_usage` in the project-files MCP server.
 * This read side feeds the ConsistencyPanel's post-run "Files used by this run"
 * section. ACL follows the run → task team guard used by run-owned routes.
 */

import type { AuthContext } from "@/api/middleware/auth.ts";
import { requireRunAccess } from "@/api/middleware/require-owner.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";

export interface RunFileUsageRow {
  file_id: string;
  file_name: string;
  usage_type: "reused_asset" | "reference_only" | "content_source" | "brand_rule" | "edited";
  phase: string;
  role: string;
  recorded_at: Date;
}

export function createFileUsageHandler(pool: PgPool) {
  return async function handleFileUsage(_req: Request, runId: string, ctx: AuthContext): Promise<Response> {
    if (!isValidUUID(runId)) {
      throw new ValidationError("run_id must be a valid UUID", {
        run_id: "must be a valid UUID",
      });
    }

    const runCheck = await pool.query<{ id: string }>(`SELECT id FROM runs WHERE id = $1`, [runId]);
    if (!runCheck.rows[0]) {
      throw new NotFoundError("Run", runId);
    }

    await requireRunAccess(pool, runId, ctx, "view");

    const result = await pool.query<RunFileUsageRow>(
      `SELECT
         pfu.file_id,
         pf.name AS file_name,
         pfu.usage_type,
         pfu.phase,
         pfu.role,
         pfu.recorded_at
       FROM project_file_usage pfu
       JOIN project_files pf ON pf.id = pfu.file_id
       WHERE pfu.run_id = $1
       ORDER BY pfu.recorded_at ASC, pfu.id ASC`,
      [runId],
    );

    return jsonResponse(result.rows);
  };
}
