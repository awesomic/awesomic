/**
 * Where seeding reads the project's own `ignore` setting from.
 *
 * What a project ignores is the user's call, written in `somic.runtime.json`
 * (or the file it points at); seeding only reads it. A config Studio creates
 * starts with `DEFAULT_PROJECT_IGNORE` (project-ignore-default.ts), and a
 * capped turn-end Drive listing adds the generated folders it met (project-ignore-add.ts).
 */

import type { PgPool } from "@/db/pool.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import {
  hostWorkspaceIgnoreFileReader,
  type WorkspaceIgnoreFileRead,
  type WorkspaceIgnoreFileReader,
} from "./workspace-ignore-rules.ts";

/**
 * The ignore-setting reader seeding uses: the host copy, else the project's
 * saved Files copy (the config and any nested ignore file it names). A fresh host tree (import, host rebuild) has no config
 * yet — seeding writes Files to the host only after the folder pass — so the
 * host alone would apply no rules and recreate every ignored folder.
 */
export function hostThenFilesIgnoreFileReader(
  pool: Pick<PgPool, "query">,
  storage: StorageDriver,
  projectId: string,
  rootFd: number,
): WorkspaceIgnoreFileReader {
  const host = hostWorkspaceIgnoreFileReader(rootFd);
  return async (relPath, maxBytes) => {
    const read = await host(relPath, maxBytes);
    return read.kind === "absent" ? readFileFromFiles(pool, storage, projectId, relPath, maxBytes) : read;
  };
}

/**
 * A file's saved Files copy, found by walking its folders from the project
 * root. The config may name a nested ignore file (`.studio/ignore`), so a
 * nested path resolves too; a missing or trashed folder reads as absent.
 */
async function readFileFromFiles(
  pool: Pick<PgPool, "query">,
  storage: StorageDriver,
  projectId: string,
  relPath: string,
  maxBytes: number,
): Promise<WorkspaceIgnoreFileRead> {
  const segments = relPath.split("/");
  const name = segments.pop();
  if (!name || segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return { kind: "absent" };
  }
  let parentFolderId: string | null = null;
  for (const folderName of segments) {
    const folder: { rows: Array<{ id: string }> } = await pool.query<{ id: string }>(
      `SELECT id
         FROM project_folders
        WHERE project_id = $1 AND parent_folder_id IS NOT DISTINCT FROM $2::uuid AND name = $3
          AND deleted_at IS NULL
        LIMIT 1`,
      [projectId, parentFolderId, folderName],
    );
    const id: string | undefined = folder.rows[0]?.id;
    if (!id) return { kind: "absent" };
    parentFolderId = id;
  }
  const row = await pool.query<{ storage_path: string | null; size_bytes: string | number | null }>(
    `SELECT storage_path, size_bytes
       FROM project_files
      WHERE project_id = $1 AND parent_folder_id IS NOT DISTINCT FROM $2::uuid AND name = $3
        AND deleted_at IS NULL AND upload_status = 'active'
      ORDER BY updated_at DESC
      LIMIT 1`,
    [projectId, parentFolderId, name],
  );
  const found = row.rows[0];
  if (!found) return { kind: "absent" };
  if (!found.storage_path || Number(found.size_bytes ?? 0) > maxBytes) return { kind: "unreadable" };
  const bytes = new Uint8Array(await new Response(await storage.getStream(found.storage_path)).arrayBuffer());
  return bytes.byteLength > maxBytes ? { kind: "unreadable" } : { kind: "data", bytes };
}
