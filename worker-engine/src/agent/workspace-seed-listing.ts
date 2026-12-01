/**
 * Lists the project files a turn seed may materialize, one bounded page at a
 * time.
 *
 * The seed used to read every live file of the project (plus its version) in
 * one statement and resolve every canonical path before charging the 60 MB
 * budget. On a 150k-file project that statement spilled to disk and failed.
 * Now the order is the same — attached (priority) files first, then newest
 * first — but rows arrive in keyset pages, paths are resolved per page, and
 * the caller stops pulling pages once the budget is full.
 *
 * Each workspace path is listed once, from its canonical row
 * (`pickCanonicalRowPerPath`: the row the canonical writer updates). Two rows
 * can resolve to one path (a folder-form row workspace sync wrote and an older
 * flat row whose `name` holds the whole path), and the seed writes a path
 * first-write-wins, so an attached older copy listed first used to put stale
 * bytes back after a sandbox replacement (issue #2179). A folder-form row is
 * always its path's canonical row; any other spelling is listed only when it
 * is, so a page never lists a copy whose canonical row it did not see (too
 * large for the budget, or on a later page): that path is absent, never stale.
 * Rows are only selected, never changed.
 */

import type { PgPool } from "@/db/pool.ts";
import { isUuid } from "@/project-files/agent-project-file-sync.ts";
import {
  loadCanonicalProjectFilePaths,
  resolveEachProjectFilePath,
} from "@/project-files/canonical-project-file-path.ts";
import {
  PROJECT_FILE_RECENCY_SQL,
  pickCanonicalRowPerPath,
  projectFileFormRank,
} from "@/project-files/canonical-row-per-path.ts";
import { candidateNamesForPath } from "@/project-files/project-file-path.ts";
import { projectFileWorkspacePath } from "./prompt-attachments.ts";
import { isIgnoredWorkspacePath } from "./workspace.ts";
import type { WorkspaceIgnoreRules } from "./workspace-ignore-rules.ts";

export const PROJECT_FILE_SEED_PAGE_SIZE = 2_000;

/** Uploaded font formats the seed stages for renderers; one list for TS and SQL. */
const FONT_MIME_BY_EXTENSION = {
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  otf: "font/otf",
} as const;

export function canonicalFontMime(relPath: string): string | null {
  const extension = relPath.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  return extension && Object.hasOwn(FONT_MIME_BY_EXTENSION, extension)
    ? FONT_MIME_BY_EXTENSION[extension as keyof typeof FONT_MIME_BY_EXTENSION]
    : null;
}

// SQL narrows a Drive turn to font-named rows; the TS check on the resolved
// path stays the exact rule. Trailing whitespace is allowed because the legacy
// workspace path trims the name.
const FONT_NAME_SQL = `pf.name ~* '\\.(${Object.keys(FONT_MIME_BY_EXTENSION).join("|")})\\s*$'`;

export interface ProjectFileSeedRow {
  id: string;
  kind: string;
  name: string;
  /** With `name`, the row's form, which decides its path's canonical row. */
  parent_folder_id: string | null;
  mime_type: string | null;
  size_bytes: string | number | null;
  storage_path: string | null;
  external_url: string | null;
  purpose: string | null;
  /** Only link rows carry metadata; it is rendered into the link's reference. */
  metadata: unknown;
  checksum_sha256: string | null;
  /** Exact `updated_at` text, the keyset cursor. */
  seed_cursor_at?: string;
  workspaceModelEnabled?: boolean;
  canonicalRelativePath?: string;
}

export interface ProjectFileSeedPage {
  /**
   * The first page is always the attached (priority) files, possibly empty. An
   * attached path is listed as its canonical row, which may be a different row
   * than the attached id.
   */
  priority: boolean;
  rows: ProjectFileSeedRow[];
}

export interface ProjectFileSeedListingOptions {
  projectId: string;
  priorityProjectFileIds: readonly string[];
  ignoreRules: WorkspaceIgnoreRules;
  /** A Drive turn only reads uploaded fonts. */
  fontsOnly: boolean;
  /**
   * Read before each newest-first page. Once it returns a byte count, that page
   * only lists links and rows whose recorded size fits it: a larger row could
   * never be seeded, so it is not read.
   */
  admittableBytes?: () => number | null;
  pageSize?: number;
}

const SEED_COLUMNS = `pf.id, pf.kind, pf.name, pf.parent_folder_id, pf.mime_type, pf.size_bytes, pf.storage_path,
            pf.external_url, pf.purpose,
            CASE WHEN pf.kind = 'link' THEN pf.metadata END AS metadata,
            pfv.checksum_sha256, pf.updated_at::text AS seed_cursor_at`;

/**
 * Yields the priority page first, then non-priority pages ordered
 * `updated_at DESC, id DESC` — together exactly
 * `ORDER BY (id = ANY(priority)) DESC, updated_at DESC, id DESC`, read as two
 * index-friendly scans. Ignored and (on a Drive turn) non-font rows are
 * dropped per page, and so is a row whose path an earlier page already listed
 * or whose path's canonical row is another row. Stop iterating to stop reading.
 */
export async function* listProjectFileSeedPages(
  pool: Pick<PgPool, "query">,
  options: ProjectFileSeedListingOptions,
): AsyncGenerator<ProjectFileSeedPage> {
  const pageSize = options.pageSize ?? PROJECT_FILE_SEED_PAGE_SIZE;
  // A non-UUID id can never match a row; dropping it keeps the uuid[] cast safe.
  const priorityIds = [...new Set(options.priorityProjectFileIds)].filter(isUuid);
  const fontFilter = options.fontsOnly ? `AND ${FONT_NAME_SQL}` : "";

  const priorityRows =
    priorityIds.length === 0
      ? []
      : (
          await pool.query<ProjectFileSeedRow>(
            `SELECT ${SEED_COLUMNS}
               FROM project_files pf
               LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
              WHERE pf.project_id = $1
                AND pf.id = ANY($2::uuid[])
                AND pf.deleted_at IS NULL
                AND pf.upload_status = 'active'
                ${fontFilter}
              ORDER BY pf.updated_at DESC, pf.id DESC`,
            [options.projectId, priorityIds],
          )
        ).rows;
  const admittedPriority = await admitRows(pool, options, priorityRows);
  const canonicalAtPriorityPaths = await canonicalRowByPath(pool, options.projectId, admittedPriority);
  const listedPaths = new Set<string>();
  const priority: ProjectFileSeedRow[] = [];
  for (const row of admittedPriority) {
    const path = projectFileWorkspacePath(row);
    if (listedPaths.has(path)) continue;
    listedPaths.add(path);
    priority.push(canonicalAtPriorityPaths.get(path) ?? row);
  }
  // A canonical row standing in for an attached one must not be listed again.
  const priorityListedIds = [...new Set([...priorityIds, ...priority.map((row) => row.id)])];
  yield { priority: true, rows: priority };

  let cursor: { at: string; id: string } | null = null;
  for (;;) {
    const params: unknown[] = [options.projectId, priorityListedIds, pageSize];
    let keyset = "";
    if (cursor) {
      params.push(cursor.at, cursor.id);
      keyset = `AND (pf.updated_at, pf.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
    }
    let sizeFilter = "";
    const admittable = options.admittableBytes?.() ?? null;
    if (admittable !== null) {
      params.push(admittable);
      // A link's reference holds at least its name and URL, so that is a safe lower bound.
      sizeFilter = `AND (CASE WHEN pf.kind = 'link'
                              THEN octet_length(pf.name) + octet_length(COALESCE(pf.external_url, ''))
                              ELSE pf.size_bytes END) <= $${params.length}`;
    }
    const page = await pool.query<ProjectFileSeedRow>(
      `SELECT ${SEED_COLUMNS}
         FROM project_files pf
         LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
        WHERE pf.project_id = $1
          AND NOT (pf.id = ANY($2::uuid[]))
          AND pf.deleted_at IS NULL
          AND pf.upload_status = 'active'
          ${fontFilter}
          ${keyset}
          ${sizeFilter}
        ORDER BY pf.updated_at DESC, pf.id DESC
        LIMIT $3`,
      params,
    );
    if (page.rows.length > 0) {
      const admitted = (await admitRows(pool, options, page.rows)).filter(
        (row) => !listedPaths.has(projectFileWorkspacePath(row)),
      );
      // A folder-form row is always its path's canonical row. Any other
      // spelling (a legacy flat row) is listed only when it is, whatever page
      // or size filter its path's canonical row fell on; those rows are few.
      const otherForms = admitted.filter((row) => projectFileFormRank(row) !== 0);
      const canonical = otherForms.length > 0 ? await canonicalRowByPath(pool, options.projectId, otherForms) : null;
      const rows = admitted.filter((row) => {
        const path = projectFileWorkspacePath(row);
        if (listedPaths.has(path)) return false;
        if (projectFileFormRank(row) !== 0 && (canonical?.get(path)?.id ?? row.id) !== row.id) return false;
        listedPaths.add(path);
        return true;
      });
      yield { priority: false, rows };
    }
    const last = page.rows.at(-1);
    if (page.rows.length < pageSize || !last?.seed_cursor_at) return;
    cursor = { at: last.seed_cursor_at, id: last.id };
  }
}

async function admitRows(
  pool: Pick<PgPool, "query">,
  options: ProjectFileSeedListingOptions,
  rows: readonly ProjectFileSeedRow[],
): Promise<ProjectFileSeedRow[]> {
  if (rows.length === 0) return [];
  const canonical = await loadCanonicalProjectFilePaths(
    pool,
    options.projectId,
    rows.map((row) => row.id),
  );
  return (
    rows
      .map((row) => ({
        ...row,
        workspaceModelEnabled: canonical.workspaceModelEnabled,
        canonicalRelativePath: canonical.paths.get(row.id),
      }))
      // A name no project path can carry has no canonical path: it cannot be seeded.
      .filter((row) => !row.workspaceModelEnabled || row.canonicalRelativePath !== undefined)
      .filter((row) => !isIgnoredWorkspacePath(projectFileWorkspacePath(row), options.ignoreRules))
      .filter((row) => !options.fontsOnly || canonicalFontMime(projectFileWorkspacePath(row)) !== null)
  );
}

/**
 * The canonical live row (`pickCanonicalRowPerPath`) at each of these rows'
 * workspace paths. Without the workspace model every path carries its row id,
 * so no two rows share one and the map is empty.
 *
 * A row can only share path `a/b/c` when its `name` is a suffix of the path
 * (`candidateNamesForPath`, read through the `(project_id, lower(name))` index)
 * and either it has no folder and its name is the whole path, or its folder's
 * name, `/`, and its name together are a suffix too (a name of either may hold
 * several segments). Both lists grow linearly with path depth; only the rows
 * they admit have their paths resolved and compared exactly.
 */
async function canonicalRowByPath(
  pool: Pick<PgPool, "query">,
  projectId: string,
  rows: readonly ProjectFileSeedRow[],
): Promise<Map<string, ProjectFileSeedRow>> {
  if (rows[0]?.workspaceModelEnabled !== true) return new Map();
  const paths = [...new Set(rows.map(projectFileWorkspacePath))];
  const suffixes = [...new Set(paths.flatMap(candidateNamesForPath))];
  const candidates = await pool.query<ProjectFileSeedRow>(
    `SELECT ${SEED_COLUMNS}
       FROM project_files pf
       LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
       LEFT JOIN project_folders parent ON parent.id = pf.parent_folder_id
      WHERE pf.project_id = $1
        AND pf.deleted_at IS NULL
        AND pf.upload_status = 'active'
        AND lower(pf.name) = ANY(ARRAY(SELECT lower(wanted) FROM unnest($2::text[]) AS wanted))
        AND ((pf.parent_folder_id IS NULL AND pf.name = ANY($3::text[]))
             OR parent.name || '/' || pf.name = ANY($2::text[]))
      ORDER BY ${PROJECT_FILE_RECENCY_SQL}`,
    [projectId, suffixes, paths],
  );
  // Skip-safe: an unrelated candidate with a broken chain must not fail the turn.
  const candidatePaths = await resolveEachProjectFilePath(
    pool,
    projectId,
    candidates.rows.map((row) => row.id),
  );
  const canonicalByPath = new Map<string, ProjectFileSeedRow>();
  for (const [path, { row }] of pickCanonicalRowPerPath(candidates.rows, (row) => candidatePaths.get(row.id))) {
    canonicalByPath.set(path, { ...row, workspaceModelEnabled: true, canonicalRelativePath: path });
  }
  return canonicalByPath;
}
