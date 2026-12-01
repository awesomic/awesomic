/**
 * Which live `project_files` row is the file at a workspace path.
 *
 * One path can hold two live rows: the folder-form row workspace sync writes
 * (`index.html` in folder `out`) and an older flat row whose `name` holds the
 * whole path (`out/index.html`). The unique index includes the folder, so both
 * are legal at once (issue #2179).
 *
 * The file is the row the canonical writer updates at that path
 * (`resolveProjectFileLocation` in workspace-sync.ts): the folder-form row
 * when there is one, else the root row whose name is the whole path, else any
 * other spelling. `updated_at` alone cannot decide it: the trigger bumps it on
 * every UPDATE, a metadata-only job included, and a reader that chose a
 * different row than the writer would compare-and-set against the wrong row
 * forever. Among rows of one form, the newest wins. Every reader that turns
 * rows into files — the per-turn seed and the project Drive mirror — uses this
 * rule. Rows are only selected, never changed.
 */

/** Newest first; `id` breaks an `updated_at` tie so the choice is deterministic. Rows aliased `pf`. */
export const PROJECT_FILE_RECENCY_SQL = "pf.updated_at DESC, pf.id DESC";

export interface ProjectFileFormRow {
  name: string;
  parent_folder_id: string | null;
}

/**
 * 0: folder form, a one-segment name (in a folder chain, or at the root);
 * 1: a root row whose name holds the whole path;
 * 2: any other spelling (a multi-segment name inside a folder), which no writer targets.
 */
export function projectFileFormRank(row: ProjectFileFormRow): 0 | 1 | 2 {
  if (!row.name.includes("/")) return 0;
  return row.parent_folder_id === null ? 1 : 2;
}

export interface CanonicalRowAtPath<T> {
  /** The file at the path. */
  row: T;
  /** The other live rows at the exact same path, newest first. */
  shadows: T[];
}

/**
 * The canonical row per path from rows already in `PROJECT_FILE_RECENCY_SQL`
 * order, matched by exact path; a row with no path is left out. The map keeps
 * the order in which each path was first met.
 */
export function pickCanonicalRowPerPath<T extends ProjectFileFormRow>(
  rowsNewestFirst: Iterable<T>,
  pathOf: (row: T) => string | undefined,
): Map<string, CanonicalRowAtPath<T>> {
  const byPath = new Map<string, CanonicalRowAtPath<T>>();
  for (const row of rowsNewestFirst) {
    const path = pathOf(row);
    if (path === undefined) continue;
    const current = byPath.get(path);
    if (!current) {
      byPath.set(path, { row, shadows: [] });
    } else if (projectFileFormRank(row) < projectFileFormRank(current.row)) {
      byPath.set(path, { row, shadows: [current.row, ...current.shadows] });
    } else {
      current.shadows.push(row);
    }
  }
  return byPath;
}
