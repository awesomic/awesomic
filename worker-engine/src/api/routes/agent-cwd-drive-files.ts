/**
 * Session file reads for a project on its project VM (`agent-cwd.ts`).
 *
 * On such a project the Drive is the one tree and its Files rows are the read
 * copy the mirror keeps; the worker host folder at `cwd_path` is a stale
 * leftover. So the session file route reads the Files store, never the host,
 * and never wakes a sleeping VM; a path Files has not mirrored yet is read off
 * the Drive only while the VM is awake (`readDriveFileIfAwake`). Every live Files row of the project is
 * readable here: an upload, a Files edit and a mirror row are all the
 * project's own current bytes, so no per-row read provenance is asked for.
 */

import { detectMime, type WorkspaceFile } from "@/agent/workspace.ts";
import { AGENT_CWD_MISS_REASONS, type AgentCwdMissReason } from "@/api/routes/agent-cwd-miss-reason.ts";
import type { PgPool } from "@/db/pool.ts";
import { resolveProjectFilePaths } from "@/project-files/project-file-path.ts";
import { findLiveProjectFileAtPath, type LiveProjectFile } from "@/project-files/project-tree-files-source.ts";

/** A live Files row with stored bytes: what the route streams. */
export type DriveProjectFile = LiveProjectFile;

const LIVE_STORED_FILE_SQL = `pf.project_id = $1
        AND pf.deleted_at IS NULL
        AND pf.upload_status = 'active'
        AND pf.storage_path IS NOT NULL`;

/** The one live Files row at `path`, or why there is none. Two rows at one path fail closed. */
export async function findDriveProjectFile(
  pool: Pick<PgPool, "query">,
  projectId: string,
  path: string,
): Promise<DriveProjectFile | AgentCwdMissReason> {
  const file = await findLiveProjectFileAtPath(pool, projectId, path);
  if (file === "missing") return AGENT_CWD_MISS_REASONS.notInProjectFiles;
  if (file === "ambiguous") return AGENT_CWD_MISS_REASONS.durableCopyAmbiguous;
  return file;
}

/** Every live Files row of the project as a session file tree, sorted by path. */
export async function listDriveProjectFiles(pool: Pick<PgPool, "query">, projectId: string): Promise<WorkspaceFile[]> {
  const rows = (
    await pool.query<{
      id: string;
      name: string;
      parent_folder_id: string | null;
      metadata: unknown;
      size_bytes: number | string | null;
      updated_at: Date | string | null;
    }>(
      `SELECT pf.id, pf.name, pf.parent_folder_id, pf.metadata, pf.size_bytes, pf.updated_at
         FROM project_files pf
        WHERE ${LIVE_STORED_FILE_SQL}`,
      [projectId],
    )
  ).rows;
  const paths = await resolveProjectFilePaths(pool, projectId, rows);
  const tree: WorkspaceFile[] = [];
  for (const row of rows) {
    const path = paths.get(row.id);
    if (!path) continue;
    const mtimeMs = row.updated_at ? new Date(row.updated_at).getTime() : 0;
    tree.push({ path, size: Number(row.size_bytes ?? 0), mimeType: detectMime(path), mtimeMs });
  }
  return tree.sort((a, b) => a.path.localeCompare(b.path));
}
