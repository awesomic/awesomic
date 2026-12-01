import type { PoolClient } from "pg";

/**
 * Take the per-path write lock of one project file for the rest of the
 * transaction. The canonical Files upsert, the Drive mirror and the session-file
 * route take it, so among them a check of the current bytes and the write after
 * it are one step. Writers that update a known Files row by id (the Files text
 * editor, uploads, exports) serialize on that row's `FOR UPDATE` instead; a
 * check that must exclude them locks the row too. Keyed on the case-folded
 * path, the name the unique index enforces. Re-entrant within one transaction.
 */
export async function lockProjectFilePath(
  client: Pick<PoolClient, "query">,
  projectId: string,
  relPath: string,
): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('project-file:' || $1 || ':' || lower($2), 0))`, [
    projectId,
    relPath,
  ]);
}
