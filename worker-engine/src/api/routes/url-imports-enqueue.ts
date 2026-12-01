/**
 * Idempotent enqueue helper for `project_url_imports`. Single source
 * of truth for the duplicate-click guard so the route handler can stay
 * a thin "validate input → call service → respond" sequence.
 *
 * The unique partial index on `(project_id, source_domain) WHERE status
 * IN ('queued', 'running')` (migration 074) serialises concurrent
 * inserts — a 23505 means the same domain is already in-flight for the
 * project. We swallow it and return the existing row, which is the
 * behaviour the UI expects (clicking "from URL" twice should not
 * surface an error or kick off a duplicate crawl).
 */

import type { PgPool } from "@/db/pool.ts";

export interface EnqueueProjectUrlImportArgs {
  pool: PgPool;
  projectId: string;
  sourceUrl: string;
  sourceDomain: string;
  designMdFileId: string | null;
  userId: string | null;
}

export async function enqueueProjectUrlImport(args: EnqueueProjectUrlImportArgs): Promise<string | null> {
  const { pool, projectId, sourceUrl, sourceDomain, designMdFileId, userId } = args;
  try {
    const r = await pool.query<{ id: string }>(
      `INSERT INTO project_url_imports (project_id, source_url, source_domain, design_md_file_id, status, created_by)
       VALUES ($1, $2, $3, $4, 'queued', $5)
       RETURNING id`,
      [projectId, sourceUrl, sourceDomain, designMdFileId, userId],
    );
    return r.rows[0]?.id ?? null;
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "23505") {
      const r = await pool.query<{ id: string }>(
        `SELECT id FROM project_url_imports
          WHERE project_id = $1 AND source_domain = $2 AND status IN ('queued', 'running')
          ORDER BY created_at DESC LIMIT 1`,
        [projectId, sourceDomain],
      );
      return r.rows[0]?.id ?? null;
    }
    throw err;
  }
}
