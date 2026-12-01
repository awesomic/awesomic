import type { PgPool } from "@/db/pool.ts";

/**
 * Minimal shape needed to resolve a project_files row's project-relative
 * path. Callers pass whatever subset of columns they already fetched.
 */
export interface ProjectFilePathRow {
  id: string;
  name: string;
  parent_folder_id: string | null;
  metadata: unknown;
}

/**
 * Resolve every row's full project-relative path in one batch.
 *
 * Precedence, live structure first:
 *   1. `parent_folder_id` set and its `project_folders` chain resolves ->
 *      chain joined with `name`. This is the only *authoritative* source: the
 *      chain is current by construction, so renaming a folder updates every
 *      file under it automatically.
 *   2. otherwise `metadata.source_path` when present -> a stamp recorded at
 *      write time. Nothing keeps it in sync, so it only answers for rows that
 *      have no folder row to resolve against.
 *   3. otherwise bare `name` — preserves the legacy behaviour of rows that
 *      still store the full slash path directly in `name` with
 *      `parent_folder_id = NULL`.
 *
 * Letting the stamp win over the chain would make a folder rename resolve
 * every stamped file under it to its old path, which is why the chain is
 * checked first even when both are present.
 *
 * `project_files.name` is the leaf filename only for rows created after the
 * folder model shipped (PR #1202); reading it alone as a relative path
 * silently resolves nested assets against the project root instead of their
 * real folder. Always go through this helper instead of `row.name` /
 * `metadata.source_path ?? row.name` inline.
 */
export async function resolveProjectFilePaths(
  pool: Pick<PgPool, "query">,
  projectId: string,
  rows: readonly ProjectFilePathRow[],
): Promise<Map<string, string>> {
  const entries = await resolveProjectFilePathEntries(pool, projectId, rows);
  return new Map([...entries].map(([id, entry]) => [id, entry.path]));
}

/** Which source answered for a row — live structure, a stamp, or the bare name. */
export type ProjectFilePathSource = "folder_chain" | "source_path" | "name";

export interface ProjectFilePathEntry {
  path: string;
  source: ProjectFilePathSource;
}

/**
 * Same resolution as `resolveProjectFilePaths`, but it also reports which
 * source answered. A caller breaking a tie between two rows that claim the
 * same path needs this: a `folder_chain` answer is live structure and outranks
 * a `source_path` stamp, which may be stale.
 */
export async function resolveProjectFilePathEntries(
  pool: Pick<PgPool, "query">,
  projectId: string,
  rows: readonly ProjectFilePathRow[],
): Promise<Map<string, ProjectFilePathEntry>> {
  const folderIds = [...new Set(rows.map((row) => row.parent_folder_id).filter((id): id is string => id !== null))];
  const folderPaths =
    folderIds.length > 0 ? await loadProjectFolderPaths(pool, projectId, folderIds) : new Map<string, string>();
  const result = new Map<string, ProjectFilePathEntry>();
  for (const row of rows) {
    result.set(row.id, resolveProjectFilePathEntry(row, folderPaths));
  }
  return result;
}

/**
 * Pure single-row resolver for callers that already hold a folder-path map
 * (e.g. from `resolveProjectFilePaths` or their own recursive CTE).
 */
export function resolveProjectFilePath(
  row: Pick<ProjectFilePathRow, "name" | "parent_folder_id" | "metadata">,
  folderPaths: ReadonlyMap<string, string>,
): string {
  return resolveProjectFilePathEntry(row, folderPaths).path;
}

/** Pure single-row resolver that also reports which source answered. */
export function resolveProjectFilePathEntry(
  row: Pick<ProjectFilePathRow, "name" | "parent_folder_id" | "metadata">,
  folderPaths: ReadonlyMap<string, string>,
): ProjectFilePathEntry {
  // Live folder structure beats any recorded stamp — see the precedence note
  // on resolveProjectFilePaths.
  if (row.parent_folder_id !== null) {
    const folderPath = folderPaths.get(row.parent_folder_id);
    if (folderPath) return { path: `${folderPath}/${row.name}`, source: "folder_chain" };
  }
  const metadata =
    row.metadata !== null && typeof row.metadata === "object" ? (row.metadata as Record<string, unknown>) : {};
  const sourcePath = metadata.source_path;
  if (typeof sourcePath === "string" && sourcePath.length > 0) return { path: sourcePath, source: "source_path" };
  return { path: row.name, source: "name" };
}

/**
 * Resolve a single folder's project-relative path (no trailing file name).
 * For write paths that know the destination `parent_folder_id` before the
 * `project_files` row exists yet (HTTP upload) and want to stamp
 * `metadata.source_path` on insert instead of leaving it to be derived later.
 */
export async function resolveProjectFolderPath(
  pool: Pick<PgPool, "query">,
  projectId: string,
  folderId: string,
): Promise<string | null> {
  const paths = await loadProjectFolderPaths(pool, projectId, [folderId]);
  return paths.get(folderId) ?? null;
}

// Walks DOWN from the roots at any depth. It ends on its own: a folder in a
// parent loop never hangs off a root, and `ancestry` never revisits a folder.
function folderPathsCte(live: boolean): string {
  const alive = (alias: string) => (live ? ` AND ${alias}deleted_at IS NULL` : "");
  return `WITH RECURSIVE folder_paths AS (
       SELECT id, parent_folder_id, name, name::text AS path, ARRAY[id] AS ancestry
         FROM project_folders
        WHERE project_id = $1 AND parent_folder_id IS NULL${alive("")}
       UNION ALL
       SELECT child.id, child.parent_folder_id, child.name,
              parent.path || '/' || child.name, parent.ancestry || child.id
         FROM project_folders child
         JOIN folder_paths parent ON parent.id = child.parent_folder_id
        WHERE child.project_id = $1${alive("child.")}
          AND NOT child.id = ANY(parent.ancestry)
     )`;
}

/**
 * Recursive `project_folders` path walk, exposed so a query that must FILTER on
 * the resolved path can join it. Binds `$1` to the project id and exposes
 * `folder_paths(id, path)`.
 */
export const FOLDER_PATHS_CTE = folderPathsCte(true);
/** The same walk through trashed folders too: a trashed file's folder is often trashed with it. */
export const FOLDER_PATHS_WITH_TRASHED_CTE = folderPathsCte(false);

/**
 * SQL mirror of `resolveProjectFilePathEntry`'s precedence — folder chain, then
 * `metadata.source_path`, then bare `name`. Requires the query to select from
 * `project_files pf` and `LEFT JOIN folder_paths fp ON fp.id = pf.parent_folder_id`.
 *
 * Filter-only by design: the path a caller RETURNS still comes from the TS
 * resolver, so if these two ever drift the worst case is a missed search hit,
 * never a wrong path.
 */
export const RESOLVED_PATH_SQL = `COALESCE(fp.path || '/' || pf.name, pf.metadata ->> 'source_path', pf.name)`;

/** A live, active `project_files` row whose resolved path is the one asked for. */
export interface LiveProjectFileAtPath {
  id: string;
  storage_path: string | null;
  mime_type: string | null;
}

/**
 * Every name a row could store and still resolve to `path`: the whole path (a
 * legacy slash-in-name row) and each tail after a `/` (a leaf, or a name below
 * any folder split). A folder-chain path always ends in `/<name>`.
 */
export function candidateNamesForPath(path: string): string[] {
  const names = new Set([path]);
  for (let index = path.indexOf("/"); index !== -1; index = path.indexOf("/", index + 1)) {
    names.add(path.slice(index + 1));
  }
  return [...names];
}

/**
 * Every live, active row of the project whose resolved path
 * (`resolveProjectFilePathEntry`: folder chain, then `metadata.source_path`,
 * then bare `name`) is exactly `path`, ordered by id. Callers decide what two
 * matches mean.
 *
 * Indexed predicates pick the few rows that could match — a stored name from
 * `candidateNamesForPath` through `(project_id, lower(name))`, or the
 * `metadata.source_path` stamp through its own index — and only those rows'
 * paths are resolved. Filtering a join of every file against
 * `FOLDER_PATHS_CTE` instead made the planner walk the whole table row by row:
 * on a 155 000-file project an agent's page save hit its 60 s limit.
 */
export async function findLiveProjectFilesAtPath(
  pool: Pick<PgPool, "query">,
  projectId: string,
  path: string,
): Promise<LiveProjectFileAtPath[]> {
  const candidates = await pool.query<LiveProjectFileAtPath & ProjectFilePathRow>(
    // Only the stamp the resolver reads, not the whole metadata document: a
    // common leaf name (index.html, package.json) can match thousands of rows.
    `SELECT id, name, parent_folder_id, jsonb_build_object('source_path', metadata -> 'source_path') AS metadata,
            storage_path, mime_type
       FROM project_files
      WHERE project_id = $1
        AND deleted_at IS NULL
        AND upload_status = 'active'
        AND (lower(name) = ANY(ARRAY(SELECT lower(wanted) FROM unnest($3::text[]) AS wanted))
             OR metadata ->> 'source_path' = $2)
      ORDER BY id`,
    [projectId, path, candidateNamesForPath(path)],
  );
  const paths = await resolveProjectFilePathEntries(pool, projectId, candidates.rows);
  return candidates.rows
    .filter((row) => paths.get(row.id)?.path === path)
    .map((row) => ({ id: row.id, storage_path: row.storage_path, mime_type: row.mime_type }));
}

async function loadProjectFolderPaths(
  pool: Pick<PgPool, "query">,
  projectId: string,
  folderIds: readonly string[],
): Promise<Map<string, string>> {
  const result = await pool.query<{ id: string; path: string }>(
    `${FOLDER_PATHS_CTE}
     SELECT id::text, path FROM folder_paths WHERE id = ANY($2::uuid[])`,
    [projectId, [...folderIds]],
  );
  return new Map(result.rows.map((row) => [row.id, row.path]));
}
