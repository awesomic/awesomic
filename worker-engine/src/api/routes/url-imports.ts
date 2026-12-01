/**
 * GET /api/projects/:project_id/url-imports — read-only status list.
 *
 * Lets the UI banner reconcile after an SSE drop or a hard reload — it
 * reads the latest crawl row for the project and decides whether to
 * keep the spinner up. SSE remains the primary push channel; this is
 * the consistency rail.
 */

import {
  createProjectAccessMiddleware,
  type ProjectAccessContext,
  projectIdFromPath,
} from "@/api/middleware/project-access.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";

interface UrlImportRow {
  id: string;
  source_url: string;
  source_domain: string;
  status: string;
  asset_count: number;
  error: string | null;
  created_at: string;
  completed_at: string | null;
}

export function createUrlImportsRoutes({ pool }: { pool: PgPool }) {
  const { withProjectAccess } = createProjectAccessMiddleware(pool);
  const projectPattern = /^\/projects\/([a-f0-9-]{36})\/url-imports/;

  async function listProjectUrlImports(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const r = await pool.query<UrlImportRow>(
      `SELECT id, source_url, source_domain, status, asset_count, error,
              created_at::text AS created_at, completed_at::text AS completed_at
         FROM project_url_imports
        WHERE project_id = $1
        ORDER BY created_at DESC
        LIMIT 25`,
      [ctx.projectId],
    );
    return jsonResponse({ imports: r.rows });
  }

  return {
    listProjectUrlImports: withProjectAccess(projectIdFromPath(projectPattern))(listProjectUrlImports),
  };
}
