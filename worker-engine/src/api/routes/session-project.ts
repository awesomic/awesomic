import type { AuthContext } from "@/api/middleware/auth.ts";
import { requireAgentSessionViewer } from "@/api/middleware/require-owner.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";

export function createSessionProjectHandler(pool: PgPool) {
  async function get(sessionId: string, ctx: AuthContext): Promise<Response> {
    if (!isValidUUID(sessionId)) throw new ValidationError("session_id must be a valid UUID");
    await requireAgentSessionViewer(pool, sessionId, ctx);
    const result = await pool.query<{ project_id: string | null; project_name: string | null }>(
      `SELECT p.id AS project_id, p.name AS project_name
         FROM agent_sessions s
         JOIN tasks t ON t.id = s.task_id
         LEFT JOIN projects p ON p.id = t.project_id AND p.status = 'active'
        WHERE s.id = $1`,
      [sessionId],
    );
    const row = result.rows[0];
    if (!row) throw new NotFoundError("Session", sessionId);
    return jsonResponse({ project_id: row.project_id, project_name: row.project_name });
  }

  /** GET /agent/sessions/:id/project — the active project a viewable session belongs to; archived projects are not routable, so they resolve to null. */
  function handle(req: Request, ctx: AuthContext): Promise<Response> {
    const match = /^\/agent\/sessions\/([0-9a-f-]+)\/project$/i.exec(new URL(req.url).pathname);
    return get(match?.[1] ?? "", ctx);
  }

  return { get, handle };
}
