import type { PgPool } from "@/db/pool.ts";
import { isSafePathSegment } from "@/workspace-rollout/workspace-project-files-projection.ts";

export async function loadCanonicalProjectFilePaths(
  pool: Pick<PgPool, "query">,
  projectId: string,
  fileIds: readonly string[],
): Promise<{ workspaceModelEnabled: boolean; paths: Map<string, string> }> {
  const project = await pool.query<{ workspace_model_enabled: boolean }>(
    `SELECT workspace_model_enabled FROM projects WHERE id = $1`,
    [projectId],
  );
  const workspaceModelEnabled = project.rows[0]?.workspace_model_enabled === true;
  if (!workspaceModelEnabled || fileIds.length === 0) return { workspaceModelEnabled, paths: new Map() };
  return { workspaceModelEnabled, paths: await resolveProjectFilePaths(pool, projectId, fileIds) };
}

/**
 * The workspace-relative path of each requested live file, whatever the
 * project's current rollout flag says. A file whose stored name no project
 * path can carry (a segment `isSafePathSegment` refuses, such as `a\b.txt`)
 * has no path and is left out: one such file used to fail every listing of
 * its project, and every turn with it. Throws unless every other one resolves.
 */
export async function resolveProjectFilePaths(
  pool: Pick<PgPool, "query">,
  projectId: string,
  fileIds: readonly string[],
): Promise<Map<string, string>> {
  const paths = new Map<string, string>();
  let unaddressable = 0;
  for (const row of await queryProjectFileChains(pool, projectId, fileIds)) {
    if (row.parent_folder_id !== null && row.folder_path === null) {
      throw new Error("PROJECT_WORKSPACE_CANONICAL_PATH_UNRESOLVED");
    }
    // `project_files.name` carries a workspace-relative path, not a single
    // segment: workspace sync keys files by (project, name) and generated
    // media lands as `images/img-*.png` with no `project_folders` row. Only
    // the split segments are validated — asserting the whole name rejected
    // every such file and crashed the turn (PROJECT_WORKSPACE_ROLLOUT_UNSAFE_PATH).
    const path = row.folder_path ? `${row.folder_path}/${row.name}` : row.name;
    if (!path.split("/").every(isSafePathSegment)) {
      unaddressable += 1;
      continue;
    }
    paths.set(row.id, path);
  }
  if (paths.size + unaddressable !== fileIds.length) throw new Error("PROJECT_WORKSPACE_CANONICAL_PATH_UNRESOLVED");
  return paths;
}

/**
 * The path of each requested live file that resolves, skipping the rest: a
 * broken folder chain, an unsafe segment, or a file deleted meanwhile drops
 * that file only. For a reader that must not fail because of an unrelated file.
 */
export async function resolveEachProjectFilePath(
  pool: Pick<PgPool, "query">,
  projectId: string,
  fileIds: readonly string[],
): Promise<Map<string, string>> {
  const paths = new Map<string, string>();
  for (const row of await queryProjectFileChains(pool, projectId, fileIds)) {
    if (row.parent_folder_id !== null && row.folder_path === null) continue;
    const path = row.folder_path ? `${row.folder_path}/${row.name}` : row.name;
    if (!path.split("/").every(isSafePathSegment)) continue;
    paths.set(row.id, path);
  }
  return paths;
}

async function queryProjectFileChains(
  pool: Pick<PgPool, "query">,
  projectId: string,
  fileIds: readonly string[],
): Promise<Array<{ id: string; name: string; parent_folder_id: string | null; folder_path: string | null }>> {
  if (fileIds.length === 0) return [];
  const result = await pool.query<{
    id: string;
    name: string;
    parent_folder_id: string | null;
    folder_path: string | null;
  }>(
    // Walk UP from each requested file's folder by primary key, so the cost is
    // files x depth. Walking DOWN from the roots built every folder path in the
    // project first; on freshly inserted rows (no planner statistics) Postgres
    // joined that walk quadratically: 48 s for one 25,000-folder `node_modules`.
    // A path resolves only when the whole chain is live, in this project,
    // acyclic, and ends at a root, at any depth: `ancestry` stops a parent loop.
    `WITH RECURSIVE requested AS (
       SELECT pf.id, pf.name, pf.parent_folder_id
         FROM project_files pf
        WHERE pf.project_id = $1 AND pf.id = ANY($2::uuid[])
          AND pf.deleted_at IS NULL AND pf.upload_status = 'active'
     ), chains AS (
       SELECT r.id AS file_id, folder.parent_folder_id AS next_id, folder.name::text AS path,
              ARRAY[folder.id] AS ancestry
         FROM requested r
         JOIN project_folders folder ON folder.id = r.parent_folder_id
        WHERE folder.project_id = $1 AND folder.deleted_at IS NULL
       UNION ALL
       SELECT chain.file_id, folder.parent_folder_id, folder.name || '/' || chain.path,
              chain.ancestry || folder.id
         FROM chains chain
         JOIN project_folders folder ON folder.id = chain.next_id
        WHERE folder.project_id = $1 AND folder.deleted_at IS NULL
          AND NOT folder.id = ANY(chain.ancestry)
     )
     SELECT r.id::text, r.name, r.parent_folder_id, chain.path AS folder_path
       FROM requested r
       LEFT JOIN chains chain ON chain.file_id = r.id AND chain.next_id IS NULL`,
    [projectId, [...fileIds]],
  );
  return result.rows;
}
