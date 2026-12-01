import { createHash } from "node:crypto";
import {
  WORKSPACE_DELETE_AUTHORITY,
  WORKSPACE_DELETE_AUTHORITY_METADATA_KEY,
} from "@/agent/workspace-deletion-contract.ts";
import { matchesWorkspaceIgnoreRules } from "@/agent/workspace-ignore-rules.ts";
import { admitWorkspaceModelLifecycleWrite } from "@/agent/workspace-sync-admission.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  DRIVE_MIRRORED_FILE_KINDS,
  lockProjectFilePaths,
  MIRROR_NOT_ON_DRIVE_VERSION_METADATA_KEY,
} from "@/project-files/drive-mirror-files-store.ts";
import {
  DrivePathExistsError,
  type FilesDriveWrite,
  isProjectFilesWriteOnDrive,
} from "@/project-files/drive-write-through.ts";
import { FileRestoreConflictError, ProjectFileMutationError } from "@/project-files/file-restore-conflict.ts";
import { resolveProjectFilePaths, resolveProjectFolderPath } from "@/project-files/project-file-path.ts";
import { isExpiredTombstone } from "@/project-files/project-file-tombstone.ts";
import { loadDriveIgnoreRules } from "@/sandbox/drive-runtime-config.ts";
import { NotFoundError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import { projectWorkspaceFilesMutationFenceError } from "@/workspace-rollout/workspace-project-rollout-state.ts";

const log = createLogger("project-folder-tree");

/** Stored files streamed onto the Drive at once while a folder restore stages them. */
const DRIVE_RESTORE_STAGE_CONCURRENCY = 8;

export interface ProjectFolderTreeDeleteResult {
  deletedFolders: number;
  deletedFiles: number;
}

export interface ProjectFolderTreeRestoreResult {
  /** The restored folder's name, for the activity summary. */
  name: string;
  restoredFolders: number;
  restoredFiles: number;
}

/** One live folder or file inside a folder, with the fields `list_project_tree` reports for it. */
export interface FolderTreeItem {
  kind: "folder" | "file";
  id: string;
  parentFolderId: string | null;
  name: string;
  /** A file's `delete_file` fingerprint fields; null for a folder. */
  sizeBytes: number | null;
  sha256: string | null;
  currentVersion: number | null;
}

/**
 * The `delete_folder` fingerprint: a hash over the folder and every live folder
 * and file under it, each file with its `delete_file` fingerprint. Adding,
 * removing, renaming, moving, or changing anything inside changes it, so a
 * delete planned on an older view of the folder refuses instead of taking more.
 */
export function folderTreeFingerprint(items: readonly FolderTreeItem[]): string {
  const lines = items
    .map((item) =>
      JSON.stringify([
        item.kind,
        item.id,
        item.parentFolderId,
        item.name,
        item.sizeBytes,
        item.sha256,
        item.currentVersion,
      ]),
    )
    .sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

/** Each folder with its `folderTreeFingerprint`, from one listing of the project's live folders and files. */
export function withFolderTreeFingerprints<Folder extends { id: string; parentFolderId: string | null; name: string }>(
  folders: readonly Folder[],
  files: readonly Omit<FolderTreeItem, "kind">[],
): (Folder & { fingerprint: string })[] {
  const children = new Map<string, FolderTreeItem[]>();
  const add = (item: FolderTreeItem) => {
    if (!item.parentFolderId) return;
    const siblings = children.get(item.parentFolderId);
    if (siblings) siblings.push(item);
    else children.set(item.parentFolderId, [item]);
  };
  const folderItems = folders.map(
    ({ id, parentFolderId, name }): FolderTreeItem => ({
      kind: "folder",
      id,
      parentFolderId,
      name,
      sizeBytes: null,
      sha256: null,
      currentVersion: null,
    }),
  );
  for (const folder of folderItems) add(folder);
  for (const { id, parentFolderId, name, sizeBytes, sha256, currentVersion } of files) {
    add({ kind: "file", id, parentFolderId, name, sizeBytes, sha256, currentVersion });
  }
  return folders.map((folder, index) => {
    const items: FolderTreeItem[] = [];
    const seen = new Set<string>();
    const pending = [folderItems[index] as FolderTreeItem];
    for (let item = pending.pop(); item; item = pending.pop()) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
      if (item.kind === "folder") pending.push(...(children.get(item.id) ?? []));
    }
    return { ...folder, fingerprint: folderTreeFingerprint(items) };
  });
}

interface FolderTreeItemRow {
  kind: "folder" | "file";
  id: string;
  parent_folder_id: string | null;
  name: string;
  size_bytes: number | string | null;
  checksum_sha256: string | null;
  version_number: number | null;
}

/** Normalized as `list_project_tree` normalizes them, so both sides hash identical values. */
function folderTreeItems(rows: readonly FolderTreeItemRow[]): FolderTreeItem[] {
  return rows.map((row) => ({
    kind: row.kind,
    id: row.id,
    parentFolderId: row.parent_folder_id,
    name: row.name,
    sizeBytes: storedSize(row.size_bytes),
    sha256: row.checksum_sha256,
    currentVersion: row.version_number,
  }));
}

const LIVE_SUBTREE_SQL = `WITH RECURSIVE subtree(id) AS (
       SELECT id FROM project_folders
       WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL
       UNION ALL
       SELECT f.id FROM project_folders f
       JOIN subtree s ON f.parent_folder_id = s.id
       WHERE f.deleted_at IS NULL
     )`;

/** Refuse a delete planned on an older view of the folder before anything changes, as `delete_file`'s prepare. */
async function assertFolderTreeFingerprint(
  queryable: Pick<PgPool, "query">,
  projectId: string,
  folderId: string,
  expectedFingerprint: string,
): Promise<void> {
  const rows = await queryable.query<FolderTreeItemRow>(
    `${LIVE_SUBTREE_SQL}
     SELECT 'folder' AS kind, f.id::text, f.parent_folder_id::text, f.name,
            NULL::bigint AS size_bytes, NULL::text AS checksum_sha256, NULL::integer AS version_number
       FROM project_folders f WHERE f.id IN (SELECT id FROM subtree)
     UNION ALL
     SELECT 'file', pf.id::text, pf.parent_folder_id::text, pf.name,
            COALESCE(pfv.size_bytes, pf.size_bytes), pfv.checksum_sha256, pfv.version_number
       FROM project_files pf
       LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
      WHERE pf.parent_folder_id IN (SELECT id FROM subtree) AND pf.deleted_at IS NULL AND pf.private_chat_id IS NULL`,
    [folderId, projectId],
  );
  if (folderTreeFingerprint(folderTreeItems(rows.rows)) !== expectedFingerprint) {
    throw new ProjectFileMutationError("stale_fingerprint", "folder changed after it was inspected");
  }
}

/**
 * Soft-delete a folder with every live descendant folder and file, in one
 * statement so a crash cannot leave a half-deleted subtree. The schema cascade
 * (migration 056) fires only on hard delete, and a single-row UPDATE would
 * strand live children under a deleted parent where no listing reaches them.
 *
 * Every row gets the same `NOW()` (the transaction's time), which is what lets
 * `restoreProjectFolderTree` bring back exactly this deletion and nothing else.
 * Each file is stamped as the user's deletion, as a single-file delete is, so a
 * workspace scan never revives it. Also returns the `folderTreeFingerprint` of
 * exactly the rows it deleted.
 */
export async function softDeleteProjectFolderTree(
  queryable: Pick<PgPool, "query">,
  projectId: string,
  folderId: string,
): Promise<ProjectFolderTreeDeleteResult & { fingerprint: string }> {
  const result = await queryable.query<FolderTreeItemRow>(
    `${LIVE_SUBTREE_SQL},
     deleted_files AS (
       UPDATE project_files
       SET deleted_at = NOW(),
           metadata = metadata || jsonb_build_object($3::text, $4::text)
       WHERE parent_folder_id IN (SELECT id FROM subtree) AND deleted_at IS NULL
       RETURNING id, parent_folder_id, name, size_bytes, current_version_id
     ),
     deleted_folders AS (
       UPDATE project_folders
       SET deleted_at = NOW()
       WHERE id IN (SELECT id FROM subtree) AND deleted_at IS NULL
       RETURNING id, parent_folder_id, name
     )
     SELECT 'folder' AS kind, id::text, parent_folder_id::text, name,
            NULL::bigint AS size_bytes, NULL::text AS checksum_sha256, NULL::integer AS version_number
       FROM deleted_folders
     UNION ALL
     SELECT 'file', d.id::text, d.parent_folder_id::text, d.name,
            COALESCE(pfv.size_bytes, d.size_bytes), pfv.checksum_sha256, pfv.version_number
       FROM deleted_files d
       LEFT JOIN project_file_versions pfv ON pfv.id = d.current_version_id`,
    [folderId, projectId, WORKSPACE_DELETE_AUTHORITY_METADATA_KEY, WORKSPACE_DELETE_AUTHORITY.user],
  );
  const items = folderTreeItems(result.rows);
  return {
    deletedFolders: items.filter((item) => item.kind === "folder").length,
    deletedFiles: items.filter((item) => item.kind === "file").length,
    fingerprint: folderTreeFingerprint(items),
  };
}

/**
 * Delete a folder with everything in it, on the project Drive (when `drive` is
 * given) and in Files, in one transaction. On the Drive it holds the project's
 * file-path lock, as a Files rename does from its Drive rename to its commit
 * (`renameFilesRowThen`), and soft-deletes the rows first, which locks exactly
 * the rows it takes and checks them against the expected fingerprint before
 * the Drive changes. Only then does it delete them on the Drive, and commit.
 * A rename or move of a file inside therefore lands either before the check
 * (the delete refuses, the Drive untouched) or after the commit (it finds the
 * file gone). When the Drive delete or the commit fails, the files it removed
 * are streamed back from storage while those locks still hold, so a failed
 * delete never leaves live Files rows over a Drive that lost their bytes, and
 * never writes to a path whose row has moved.
 *
 * Both the Files route and the agent's `delete_folder` delete through here,
 * after their own access check. The agent passes the fingerprint it inspected,
 * checked first without any lock (a stale view refuses without holding up the
 * project's renames) and again on the rows the delete took, like `delete_file`'s
 * prepare and commit; a person's Files-tab delete passes null.
 */
export async function deleteProjectFolderTree(
  pool: PgPool,
  input: { projectId: string; folderId: string; drive: FilesDriveWrite | null; expectedFingerprint: string | null },
): Promise<ProjectFolderTreeDeleteResult> {
  const { projectId, folderId, drive, expectedFingerprint } = input;
  if (expectedFingerprint !== null) {
    await assertFolderTreeFingerprint(pool, projectId, folderId, expectedFingerprint);
  }
  const admitted = await admitsSharedWorkspaceWrite(projectId, drive);
  const client = await pool.connect();
  let removedFromDrive: FolderTreeOnDrive | null = null;
  try {
    await client.query("BEGIN");
    if (admitted) await admitWorkspaceModelLifecycleWrite(client, projectId);
    if (drive) await lockProjectFilePaths(client, projectId, "exclusive");
    const onDrive = drive ? await listFolderTreeOnDrive(client, drive, projectId, folderId) : null;
    const { fingerprint, ...deleted } = await softDeleteProjectFolderTree(client, projectId, folderId);
    if (expectedFingerprint !== null && fingerprint !== expectedFingerprint) {
      throw new ProjectFileMutationError("stale_fingerprint", "folder changed before deletion");
    }
    if (drive && onDrive?.root) {
      removedFromDrive = onDrive;
      await drive.apply([{ kind: "delete", paths: onDrive.paths, folder: onDrive.root }]);
    }
    await client.query("COMMIT");
    return deleted;
  } catch (error) {
    const notPutBack = drive && removedFromDrive ? await putFolderTreeBackOnDrive(drive, removedFromDrive) : [];
    await client.query("ROLLBACK").catch(() => undefined);
    if (notPutBack.length > 0) {
      throw new AggregateError(
        [error],
        `folder delete failed after removing its files from the project Drive; not put back: ${notPutBack.join(", ")}`,
      );
    }
    throw projectWorkspaceFilesMutationFenceError(error) ?? error;
  } finally {
    client.release();
  }
}

/**
 * Whether a folder delete or restore passes migration 196's fence on a
 * shared-workspace project, as a single-file delete does. On a Drive project
 * Files is the one tree, even before its Drive is bootstrapped (`drive` null
 * under a store hold): the bootstrap then removes what Files trashed. Off the
 * Drive the project tree stays the write authority and keeps the folder, so the
 * fence refuses a Files-only change, as the Files route does. Checked before the
 * transaction opens, so it never waits for a pool connection while holding one.
 */
async function admitsSharedWorkspaceWrite(projectId: string, drive: FilesDriveWrite | null): Promise<boolean> {
  return drive !== null || (await isProjectFilesWriteOnDrive(projectId));
}

/** What a folder delete removes from the Drive, and what of it storage can bring back. */
interface FolderTreeOnDrive {
  /** The folder's own path; null when it is not live. */
  root: string | null;
  /** The folder and every live folder under it, each after its parent. */
  folders: string[];
  paths: string[];
  removable: { path: string; fileId: string; storageKey: string; sizeBytes: number }[];
}

async function listFolderTreeOnDrive(
  queryable: Pick<PgPool, "query">,
  drive: FilesDriveWrite,
  projectId: string,
  folderId: string,
): Promise<FolderTreeOnDrive> {
  const folders = await listFolderTreePaths(queryable, projectId, folderId);
  const { paths, removable } = await listFolderTreeFilesOnDrive(queryable, drive, projectId, folderId);
  return { root: folders[0] ?? null, folders, paths, removable };
}

/**
 * Put a failed delete's files back, folders first (empty ones included) so the
 * tree is whole before its files land in it. A file still on the Drive is one
 * the delete had not reached, so it stays as it is. Returns what could not be
 * put back.
 */
async function putFolderTreeBackOnDrive(drive: FilesDriveWrite, removed: FolderTreeOnDrive): Promise<string[]> {
  const notPutBack: string[] = [];
  for (const path of removed.folders) {
    try {
      await drive.apply([{ kind: "make_directory", path }]);
    } catch {
      notPutBack.push(path);
    }
  }
  for (const file of removed.removable) {
    try {
      await drive.apply([{ kind: "write_stored", exclusive: true, ...file }]);
    } catch (error) {
      if (!(error instanceof DrivePathExistsError)) notPutBack.push(file.path);
    }
  }
  return notPutBack;
}

/** The live folder and every live folder under it, as project paths, each after its parent. */
async function listFolderTreePaths(
  queryable: Pick<PgPool, "query">,
  projectId: string,
  folderId: string,
): Promise<string[]> {
  const root = await resolveProjectFolderPath(queryable, projectId, folderId);
  if (root === null) return [];
  const rows = await queryable.query<{ path: string }>(
    `WITH RECURSIVE subtree AS (
       SELECT id, ''::text AS rel, 0 AS depth FROM project_folders
        WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL
       UNION ALL
       SELECT f.id, s.rel || '/' || f.name, s.depth + 1 FROM project_folders f
         JOIN subtree s ON f.parent_folder_id = s.id
        WHERE f.project_id = $2 AND f.deleted_at IS NULL
     )
     SELECT rel AS path FROM subtree ORDER BY depth`,
    [folderId, projectId],
  );
  return rows.rows.map((row) => `${root}${row.path}`);
}

/**
 * The folder's live files as the Drive delete removes them (`paths`, by exact
 * path), and those of them storage can bring back (`removable`): mirrored, not
 * owed, not ignored.
 */
async function listFolderTreeFilesOnDrive(
  queryable: Pick<PgPool, "query">,
  drive: FilesDriveWrite,
  projectId: string,
  folderId: string,
): Promise<Pick<FolderTreeOnDrive, "paths" | "removable">> {
  const rows = await queryable.query<{
    id: string;
    name: string;
    parent_folder_id: string | null;
    metadata: unknown;
    mirrored: boolean;
    storage_path: string | null;
    size_bytes: number | string | null;
  }>(
    `WITH RECURSIVE subtree(id) AS (
       SELECT id FROM project_folders WHERE id = $2 AND project_id = $1 AND deleted_at IS NULL
       UNION ALL
       SELECT f.id FROM project_folders f JOIN subtree s ON f.parent_folder_id = s.id WHERE f.deleted_at IS NULL
     )
     SELECT pf.id, pf.name, pf.parent_folder_id, pf.metadata, pfv.storage_path, pfv.size_bytes,
            (pf.upload_status = 'active' AND pf.kind = ANY($3::text[])
              AND (pf.metadata ->> $4) IS DISTINCT FROM pf.current_version_id::text) AS mirrored
       FROM project_files pf
       LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
      WHERE pf.project_id = $1 AND pf.deleted_at IS NULL
        AND pf.parent_folder_id IN (SELECT id FROM subtree)`,
    [projectId, folderId, [...DRIVE_MIRRORED_FILE_KINDS], MIRROR_NOT_ON_DRIVE_VERSION_METADATA_KEY],
  );
  const resolved = await resolveProjectFilePaths(queryable, projectId, rows.rows);
  const ignore = (await loadDriveIgnoreRules(drive.lease)).rules;
  const removable = rows.rows.flatMap((row) => {
    const path = resolved.get(row.id);
    const sizeBytes = storedSize(row.size_bytes);
    if (
      !row.mirrored ||
      !path ||
      !row.storage_path ||
      sizeBytes === null ||
      matchesWorkspaceIgnoreRules(path, ignore)
    ) {
      return [];
    }
    return [{ path, fileId: row.id, storageKey: row.storage_path, sizeBytes }];
  });
  return { paths: [...resolved.values()], removable };
}

interface FolderRestoreFolder {
  id: string;
  parent_folder_id: string | null;
  name: string;
}

interface FolderRestoreFile {
  id: string;
  parent_folder_id: string;
  name: string;
  purge_started_at: string | null;
  storage_path: string | null;
  size_bytes: number | string | null;
}

/** Exactly what one `softDeleteProjectFolderTree` call deleted: every row carries the root's `deleted_at`. */
interface FolderRestorePlan {
  root: FolderRestoreFolder;
  deletedAt: string;
  /** Root first, then each folder after its parent. */
  folders: FolderRestoreFolder[];
  files: FolderRestoreFile[];
}

/**
 * Undo `softDeleteProjectFolderTree`: bring back the folder and everything that
 * one deletion took with it, never more — the deletion whose `deleted_at` the
 * caller passes as `expectedDeletedAt`, or none (`stale_tombstone`). A file or subfolder deleted earlier on
 * its own has another `deleted_at` and stays deleted. The restore refuses
 * (`FILE_RESTORE_CONFLICT`, as a file restore does) instead of overwriting or
 * renaming: when the parent folder is deleted, when a live item already has the
 * folder's name, or when the deletion is past retention (as a file restore).
 *
 * On a Drive project the stored bytes stream into hidden temp files on the
 * Drive before the transaction and are placed after it commits, the same order
 * as a single file restore; a refused or failed restore removes them again.
 * When placing fails after the commit, the restore is undone back to the same
 * deletion (files it placed removed, rows deleted again with their original
 * time), so restoring again starts clean instead of finding a live folder with
 * missing files. Off the Drive only Files changes, so a shared-workspace project
 * refuses there, as the delete does (`admitsSharedWorkspaceWrite`). Both the Files route and the
 * agent's `restore_folder` tool restore through here, after their own access check.
 */
export async function restoreProjectFolderTree(
  pool: PgPool,
  input: { projectId: string; folderId: string; expectedDeletedAt: string; drive: FilesDriveWrite | null },
): Promise<ProjectFolderTreeRestoreResult> {
  const { projectId, folderId, drive } = input;
  const plan = await loadFolderRestorePlan(pool, projectId, folderId, input.expectedDeletedAt);
  await assertFolderRestorable(pool, projectId, plan);
  const staged = drive ? await stageFolderRestoreOnDrive(pool, drive, projectId, plan) : null;
  let committed = false;
  try {
    await commitFolderRestore(pool, projectId, plan, drive);
    committed = true;
  } finally {
    if (!committed) await staged?.discard();
  }
  if (staged) {
    const placing = await staged.place();
    if (placing.failed) await undoUnplacedFolderRestore(pool, projectId, plan, staged, placing);
  }
  return { name: plan.root.name, restoredFolders: plan.folders.length, restoredFiles: plan.files.length };
}

/** Put the Drive and Files back to the deletion this restore started from, then report the failure. */
async function undoUnplacedFolderRestore(
  pool: PgPool,
  projectId: string,
  plan: FolderRestorePlan,
  staged: StagedFolderRestore,
  placing: Extract<FolderPlaceOutcome, { failed: true }>,
): Promise<never> {
  try {
    await staged.removePlaced(placing.placed);
    await redeleteFolderRestore(pool, projectId, plan);
  } catch (undoError) {
    const unplaced = placing.unplaced.join(", ");
    throw new AggregateError(
      [placing.error, undoError],
      `folder restore could not place ${placing.unplaced.length} file(s) on the project Drive and could not undo itself; not on the Drive: ${unplaced}`,
    );
  }
  throw placing.error;
}

/** Delete the restored rows again, at the deletion's own time, so a later restore finds the same plan. */
async function redeleteFolderRestore(pool: PgPool, projectId: string, plan: FolderRestorePlan): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await admitWorkspaceModelLifecycleWrite(client, projectId);
    await client.query(
      `UPDATE project_files SET deleted_at = $3::timestamptz
        WHERE project_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
      [projectId, plan.files.map((file) => file.id), plan.deletedAt],
    );
    await client.query(
      `UPDATE project_folders SET deleted_at = $3::timestamptz
        WHERE project_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
      [projectId, plan.folders.map((folder) => folder.id), plan.deletedAt],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function loadFolderRestorePlan(
  queryable: Pick<PgPool, "query">,
  projectId: string,
  folderId: string,
  expectedDeletedAt: string,
): Promise<FolderRestorePlan> {
  const root = await queryable.query<FolderRestoreFolder & { deleted_at: string | null }>(
    `SELECT id::text, parent_folder_id::text, name, deleted_at::text
       FROM project_folders WHERE id = $1 AND project_id = $2`,
    [folderId, projectId],
  );
  const rootRow = root.rows[0];
  if (!rootRow?.deleted_at) throw new NotFoundError("deleted folder", folderId);
  // Bound to the one deletion the caller inspected, as `restore_file` is; the
  // commit re-checks it under the row lock, so a later re-delete never restores.
  if (rootRow.deleted_at !== expectedDeletedAt) throw new FileRestoreConflictError("stale_tombstone");
  // No depth cap, as in `softDeleteProjectFolderTree`: a restore must reach every
  // folder the delete reached. The migration-056 trigger already rejects cycles.
  const folders = await queryable.query<FolderRestoreFolder>(
    `WITH RECURSIVE subtree AS (
       SELECT id, parent_folder_id, name, 0 AS depth FROM project_folders
        WHERE id = $1 AND project_id = $2 AND deleted_at::text = $3
       UNION ALL
       SELECT f.id, f.parent_folder_id, f.name, s.depth + 1 FROM project_folders f
         JOIN subtree s ON f.parent_folder_id = s.id
        WHERE f.project_id = $2 AND f.deleted_at::text = $3
     )
     SELECT id::text, parent_folder_id::text, name FROM subtree ORDER BY depth`,
    [folderId, projectId, rootRow.deleted_at],
  );
  const files = await queryable.query<FolderRestoreFile>(
    `SELECT pf.id::text, pf.parent_folder_id::text, pf.name, pf.purge_started_at::text,
            pfv.storage_path, pfv.size_bytes
       FROM project_files pf
       LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
      WHERE pf.project_id = $1 AND pf.parent_folder_id = ANY($2::uuid[]) AND pf.deleted_at::text = $3`,
    [projectId, folders.rows.map((folder) => folder.id), rootRow.deleted_at],
  );
  const { deleted_at: deletedAt, ...rootFolder } = rootRow;
  return { root: rootFolder, deletedAt, folders: folders.rows, files: files.rows };
}

async function assertFolderRestorable(
  queryable: Pick<PgPool, "query">,
  projectId: string,
  plan: FolderRestorePlan,
): Promise<void> {
  if (plan.root.parent_folder_id) {
    const parent = await queryable.query<{ deleted_at: string | null }>(
      `SELECT deleted_at::text FROM project_folders WHERE id = $1 AND project_id = $2`,
      [plan.root.parent_folder_id, projectId],
    );
    if (!parent.rows[0] || parent.rows[0].deleted_at) throw new FileRestoreConflictError("parent_folder_deleted");
  }
  // Past retention its file rows may already be purged; restoring would bring back an emptied folder.
  if (isExpiredTombstone(plan.deletedAt) || plan.files.some((file) => file.purge_started_at)) {
    throw new FileRestoreConflictError("expired_tombstone");
  }
  // A folder and a file cannot share a path on the Drive or in the workspace.
  const collision = await queryable.query<{ id: string }>(
    `SELECT id::text FROM project_folders
      WHERE project_id = $1 AND deleted_at IS NULL AND id <> $2
        AND parent_folder_id IS NOT DISTINCT FROM $3 AND lower(name) = lower($4)
     UNION ALL
     SELECT id::text FROM project_files
      WHERE project_id = $1 AND deleted_at IS NULL
        AND parent_folder_id IS NOT DISTINCT FROM $3 AND lower(name) = lower($4)
     LIMIT 1`,
    [projectId, plan.root.id, plan.root.parent_folder_id, plan.root.name],
  );
  if (collision.rows[0]) throw new FileRestoreConflictError("active_name_collision");
}

async function commitFolderRestore(
  pool: PgPool,
  projectId: string,
  plan: FolderRestorePlan,
  drive: FilesDriveWrite | null,
): Promise<void> {
  // Undoing a delete takes the same admission as the delete.
  const admitted = await admitsSharedWorkspaceWrite(projectId, drive);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (admitted) await admitWorkspaceModelLifecycleWrite(client, projectId);
    const locked = await client.query<{ deleted_at: string | null }>(
      `SELECT deleted_at::text FROM project_folders WHERE id = $1 AND project_id = $2 FOR UPDATE`,
      [plan.root.id, projectId],
    );
    if (locked.rows[0]?.deleted_at !== plan.deletedAt) throw new FileRestoreConflictError("stale_tombstone");
    await assertFolderRestorable(client, projectId, plan);
    const folders = await client.query(
      `UPDATE project_folders SET deleted_at = NULL
        WHERE project_id = $1 AND id = ANY($2::uuid[]) AND deleted_at::text = $3`,
      [projectId, plan.folders.map((folder) => folder.id), plan.deletedAt],
    );
    const files = await client.query(
      `UPDATE project_files SET deleted_at = NULL, metadata = metadata - $4::text
        WHERE project_id = $1 AND id = ANY($2::uuid[]) AND deleted_at::text = $3 AND purge_started_at IS NULL`,
      [projectId, plan.files.map((file) => file.id), plan.deletedAt, WORKSPACE_DELETE_AUTHORITY_METADATA_KEY],
    );
    // Anything that changed since the plan was read makes this restore stale.
    if (folders.rowCount !== plan.folders.length || files.rowCount !== plan.files.length) {
      throw new FileRestoreConflictError("stale_tombstone");
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if ((error as { code?: string }).code === "23505") throw new FileRestoreConflictError("active_name_collision");
    throw projectWorkspaceFilesMutationFenceError(error) ?? error;
  } finally {
    client.release();
  }
}

type FolderPlaceOutcome = { failed: false } | { failed: true; error: unknown; placed: string[]; unplaced: string[] };

interface StagedFolderRestore {
  /** Rename every temp into place. Stops at the first failure and removes the temps left behind. */
  place(): Promise<FolderPlaceOutcome>;
  /** Remove the temps and the folders this restore created (only those left empty). */
  discard(): Promise<void>;
  /** Remove files this restore placed, then the folders left empty. */
  removePlaced(paths: readonly string[]): Promise<void>;
}

/**
 * Recreate the folders on the Drive and stream every stored file of the plan
 * into a hidden temp file beside its path. Paths the project ignores were
 * never removed from the Drive by the delete, so they are left alone here too.
 */
async function stageFolderRestoreOnDrive(
  queryable: Pick<PgPool, "query">,
  drive: FilesDriveWrite,
  projectId: string,
  plan: FolderRestorePlan,
): Promise<StagedFolderRestore> {
  let parentPath: string | null = null;
  if (plan.root.parent_folder_id) {
    parentPath = await resolveProjectFolderPath(queryable, projectId, plan.root.parent_folder_id);
    if (parentPath === null) throw new FileRestoreConflictError("parent_folder_deleted");
  }
  const folderPaths = new Map<string, string>();
  for (const folder of plan.folders) {
    const base = folder.id === plan.root.id ? parentPath : folderPaths.get(folder.parent_folder_id ?? "");
    folderPaths.set(folder.id, base ? `${base}/${folder.name}` : folder.name);
  }
  const rootPath = folderPaths.get(plan.root.id) ?? plan.root.name;
  const ignore = (await loadDriveIgnoreRules(drive.lease)).rules;
  const toStage = plan.files.flatMap((file) => {
    const sizeBytes = storedSize(file.size_bytes);
    const path = `${folderPaths.get(file.parent_folder_id)}/${file.name}`;
    if (!file.storage_path || sizeBytes === null || matchesWorkspaceIgnoreRules(path, ignore)) return [];
    return [{ path, fileId: file.id, storageKey: file.storage_path, sizeBytes }];
  });

  const staged: { temp: string; path: string }[] = [];
  const discard = async () => {
    await Promise.all(staged.map(({ temp }) => drive.lease.remove(temp).catch(() => undefined)));
    // Removes only folders left empty, so nothing the Drive already held goes.
    await drive.apply([{ kind: "delete", paths: [], folder: rootPath }]).catch((error) => {
      log.warn("folder restore could not tidy its Drive folders", { project_id: projectId, error: String(error) });
    });
  };
  try {
    await drive.apply([...folderPaths.values()].map((path) => ({ kind: "make_directory" as const, path })));
  } catch (error) {
    await discard();
    throw error;
  }
  // After the first failure no new stream starts; the ones already running are
  // awaited, so `discard` sees every temp they leave and none survives it.
  let next = 0;
  let failure: { error: unknown } | null = null;
  const stageNext = async () => {
    while (!failure && next < toStage.length) {
      const file = toStage[next++];
      if (!file) return;
      try {
        staged.push({ temp: await drive.stageStored(file), path: file.path });
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(DRIVE_RESTORE_STAGE_CONCURRENCY, toStage.length) }, stageNext));
  if (failure) {
    await discard();
    throw (failure as { error: unknown }).error;
  }
  return {
    discard,
    async place() {
      const placed: string[] = [];
      for (const [index, { temp, path }] of staged.entries()) {
        try {
          // A file that reached the path meanwhile stays: the Drive is the truth, as in a file restore.
          if ((await drive.placeStaged(temp, path)) === "renamed") placed.push(path);
          else log.warn("restored bytes not placed over a newer Drive file", { project_id: projectId, path });
        } catch (error) {
          const rest = staged.slice(index + 1);
          await Promise.all(rest.map((item) => drive.lease.remove(item.temp).catch(() => undefined)));
          return { failed: true, error, placed, unplaced: [path, ...rest.map((item) => item.path)] };
        }
      }
      return { failed: false };
    },
    async removePlaced(paths) {
      await drive.apply([{ kind: "delete", paths, folder: rootPath }]);
    },
  };
}

function storedSize(raw: number | string | null): number | null {
  const size = typeof raw === "string" && /^[0-9]+$/.test(raw) ? Number(raw) : raw;
  return typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? size : null;
}
