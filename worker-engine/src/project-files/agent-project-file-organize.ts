import { createHash, randomBytes } from "node:crypto";
import {
  readWorkspaceSyncOrigin,
  WORKSPACE_DELETE_AUTHORITY,
  WORKSPACE_DELETE_AUTHORITY_METADATA_KEY,
} from "@/agent/workspace-deletion-contract.ts";
import { authorizeWorkspaceSyncProjection } from "@/agent/workspace-sync-admission.ts";
import { validateName as validateProjectFileName } from "@/api/routes/files-helpers.ts";
import type { PgPool } from "@/db/pool.ts";
import { invalidateProjectContext } from "@/project-context/project-context-helpers.ts";
import {
  DEFAULT_DELETED_FILES_PAGE_SIZE,
  MAX_DELETED_FILES_PAGE_SIZE,
} from "@/project-files/agent-project-file-organize-tool-schemas.ts";
import {
  isUuid,
  type ProjectFileSyncScope,
  requireCurrentProjectDeleteAccess,
  requireCurrentProjectEditAccess,
  requireCurrentProjectViewAccess,
} from "@/project-files/agent-project-file-sync.ts";
import { MOVE_FILES_NAME_TAKEN_REASON } from "@/project-files/agent-project-file-sync-contract.ts";
import type { FilesDriveWrite } from "@/project-files/drive-write-through.ts";
import {
  ProjectFileMutationError,
  type ProjectFileRestoreConflictReason,
} from "@/project-files/file-restore-conflict.ts";
import { persistHeuristicForFile } from "@/project-files/folder-heuristic.ts";
import {
  resolveProjectFilePath,
  resolveProjectFilePaths,
  resolveProjectFolderPath,
} from "@/project-files/project-file-path.ts";
import { isExpiredTombstone } from "@/project-files/project-file-tombstone.ts";
import {
  deleteProjectFolderTree,
  type ProjectFolderTreeDeleteResult,
  restoreProjectFolderTree,
  withFolderTreeFingerprints,
} from "@/project-files/project-folder-tree.ts";
import {
  ProjectItemNameTakenError,
  projectItemNameTakenKind,
  requireProjectItemNameFree,
  writeProjectItemName,
} from "@/project-files/project-item-name-taken.ts";
import { recordProjectActivity } from "@/projects/collaboration.ts";
import { NotFoundError, ValidationError, WorkerError } from "@/shared/errors.ts";

const MAX_NAME_LENGTH = 120;
const MAX_MOVE_FILES = 50;
const PROJECT_FILE_MUTATION_OPERATION_TTL_MS = 5 * 60 * 1000;
const DESCRIPTOR_BOUND_SANDBOX_BROKER_AUTHORITY = Symbol("descriptor-bound-sandbox-project-file-mutation");

type DescriptorBoundSandboxBrokerAuthority = typeof DESCRIPTOR_BOUND_SANDBOX_BROKER_AUTHORITY;

export interface ProjectTreeFolder {
  id: string;
  parentFolderId: string | null;
  name: string;
}

export interface ProjectTreeFile {
  id: string;
  parentFolderId: string | null;
  name: string;
  kind: string;
  sizeBytes: number | null;
  sha256: string | null;
  currentVersion: number | null;
  updatedAt: string;
}

export interface ProjectTreeListedFolder extends ProjectTreeFolder {
  /** What `delete_folder` requires: changes when anything inside the folder changes. */
  fingerprint: string;
}

export interface ProjectTree {
  projectId: string;
  folders: ProjectTreeListedFolder[];
  files: ProjectTreeFile[];
}

export async function listProjectTreeForAgent(pool: PgPool, scope: ProjectFileSyncScope): Promise<ProjectTree> {
  const projectId = await requireCurrentProjectViewAccess(pool, scope);
  const folders = await pool.query<{ id: string; parent_folder_id: string | null; name: string }>(
    `SELECT id::text, parent_folder_id::text, name
       FROM project_folders
      WHERE project_id = $1 AND deleted_at IS NULL
      ORDER BY sort_order ASC, created_at ASC`,
    [projectId],
  );
  const files = await pool.query<{
    id: string;
    parent_folder_id: string | null;
    name: string;
    kind: string;
    size_bytes: number | string | null;
    checksum_sha256: string | null;
    version_number: number | null;
    updated_at: string;
    upload_status: string;
  }>(
    `SELECT pf.id::text, pf.parent_folder_id::text, pf.name, pf.kind,
            COALESCE(pfv.size_bytes, pf.size_bytes) AS size_bytes,
            pfv.checksum_sha256, pfv.version_number, pf.updated_at::text, pf.upload_status
       FROM project_files pf
       LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
      WHERE pf.project_id = $1 AND pf.deleted_at IS NULL AND pf.private_chat_id IS NULL
      ORDER BY pf.name ASC`,
    [projectId],
  );
  const liveFiles = files.rows.map((row) => ({
    id: row.id,
    parentFolderId: row.parent_folder_id,
    name: row.name,
    kind: row.kind,
    sizeBytes: normalizeSize(row.size_bytes),
    sha256: row.checksum_sha256,
    currentVersion: row.version_number,
    updatedAt: row.updated_at,
  }));
  const treeFolders = folders.rows.map((row) => ({ id: row.id, parentFolderId: row.parent_folder_id, name: row.name }));
  return {
    projectId,
    // A folder's fingerprint covers every live row its delete would take, unfinished uploads included.
    folders: withFolderTreeFingerprints(treeFolders, liveFiles),
    files: liveFiles.filter((_, index) => files.rows[index]?.upload_status === "active"),
  };
}

export async function createProjectFolderForAgent(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  input: {
    name: string;
    parentFolderId?: string | null;
    /** The Drive change, run only after access and the folder checks pass (project VM). */
    applyOnDrive?: (folder: { projectId: string; name: string; parentFolderId: string | null }) => Promise<void>;
  },
): Promise<ProjectTreeFolder> {
  const projectId = await requireCurrentProjectEditAccess(pool, scope);
  const name = validateName(input.name);
  const parentFolderId = normalizeOptionalUuid(input.parentFolderId, "parent_folder_id");
  if (parentFolderId) await requireFolderInProject(pool, projectId, parentFolderId);
  const target = { projectId, kind: "folder", name, parentFolderId } as const;
  // Before the Drive: a taken name must not leave a second directory there.
  await requireProjectItemNameFree(pool, target);
  await input.applyOnDrive?.({ projectId, name, parentFolderId });

  const result = await writeProjectItemName(pool, target, () =>
    pool.query<{ id: string; parent_folder_id: string | null; name: string }>(
      `INSERT INTO project_folders (project_id, parent_folder_id, name, created_by)
       VALUES ($1, $2, $3, $4)
       RETURNING id::text, parent_folder_id::text, name`,
      [projectId, parentFolderId, name, scope.actorUserId],
    ),
  );
  const row = result.rows[0];
  if (!row) throw new Error("failed to create folder");
  await recordProjectActivity(pool, {
    projectId,
    actorUserId: scope.actorUserId,
    entityKind: "folder",
    entityId: row.id,
    action: "created",
    summary: `Created folder ${name}`,
    metadata: { parent_folder_id: parentFolderId },
  });
  invalidateProjectContext(projectId);
  return { id: row.id, parentFolderId: row.parent_folder_id, name: row.name };
}

export interface MovedProjectPath {
  fileId: string;
  fromPath: string;
  toPath: string;
  /** Pre-move parent, so a caller can revert the durable move after a workspace mirror conflict. */
  fromParentFolderId: string | null;
}

export interface MoveProjectFilesResult {
  moved: string[];
  /** Canonical before/after paths so callers can mirror the move on a workspace filesystem. */
  movedPaths: MovedProjectPath[];
  /** `message` is the plain answer when the reason alone does not say what to do. */
  skipped: { fileId: string; reason: string; message?: string }[];
}

export async function moveProjectFilesForAgent(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  input: { fileIds: string[]; destinationFolderId?: string | null },
): Promise<MoveProjectFilesResult> {
  const projectId = await requireCurrentProjectEditAccess(pool, scope);
  const fileIds = [...new Set(input.fileIds)];
  if (fileIds.length === 0) throw new Error("file_ids must contain at least one file id");
  if (fileIds.length > MAX_MOVE_FILES) throw new Error(`file_ids must contain at most ${MAX_MOVE_FILES} files`);
  for (const fileId of fileIds) {
    if (!isUuid(fileId)) throw new Error("file_ids must be UUIDs");
  }
  const destinationFolderId = normalizeOptionalUuid(input.destinationFolderId, "destination_folder_id");
  if (destinationFolderId) await requireFolderInProject(pool, projectId, destinationFolderId);

  // Every file in this call lands in the SAME destination, so the recursive
  // project_folders walk cannot vary per file. Resolve it once here instead of
  // inside the loop, which otherwise ran one full traversal per moved file
  // (up to MAX_MOVE_FILES). Semantics are unchanged: the per-file path is still
  // derived by the shared resolver, so precedence stays folder chain ->
  // metadata.source_path -> bare name.
  const destinationFolderPaths = new Map<string, string>();
  if (destinationFolderId !== null) {
    const destinationPath = await resolveProjectFolderPath(pool, projectId, destinationFolderId);
    if (destinationPath) destinationFolderPaths.set(destinationFolderId, destinationPath);
  }

  // Pre-move canonical paths feed the workspace mirror; one batch walk for the
  // whole call keeps the folder-path traversal count constant per move call.
  const beforeRows = await pool.query<{ id: string; name: string; parent_folder_id: string | null; metadata: unknown }>(
    `SELECT id::text, name, parent_folder_id::text, metadata
       FROM project_files
      WHERE id = ANY($1::uuid[]) AND project_id = $2 AND deleted_at IS NULL AND private_chat_id IS NULL`,
    [fileIds, projectId],
  );
  const beforeById = new Map(beforeRows.rows.map((row) => [row.id, row]));
  const fromPaths = await resolveProjectFilePaths(pool, projectId, beforeRows.rows);

  const moved: string[] = [];
  const movedPaths: MovedProjectPath[] = [];
  const skipped: MoveProjectFilesResult["skipped"] = [];
  for (const fileId of fileIds) {
    const previous = beforeById.get(fileId);
    if (!previous) {
      skipped.push({ fileId, reason: "not_found" });
      continue;
    }
    if (previous.parent_folder_id === destinationFolderId) {
      skipped.push({ fileId, reason: "already_in_destination" });
      continue;
    }
    const fromPath = fromPaths.get(fileId) ?? previous.name;
    try {
      await writeProjectItemName(
        pool,
        { projectId, kind: "file", name: previous.name, parentFolderId: destinationFolderId },
        () =>
          pool.query(
            `UPDATE project_files SET parent_folder_id = $1
              WHERE id = $2 AND project_id = $3 AND deleted_at IS NULL`,
            [destinationFolderId, fileId, projectId],
          ),
      );
    } catch (error) {
      // One taken name skips that file; the files that fit still move.
      if (!(error instanceof ProjectItemNameTakenError)) throw error;
      skipped.push({ fileId, reason: MOVE_FILES_NAME_TAKEN_REASON, message: error.message });
      continue;
    }
    // Keep metadata.source_path (project-file-path.ts's highest-precedence
    // field) from going stale after the move; empty metadata forces a fresh
    // folder-chain resolution instead of reusing the pre-move value. Uses the
    // pure resolver against the destination chain resolved once above.
    const freshSourcePath = resolveProjectFilePath(
      { name: previous.name, parent_folder_id: destinationFolderId, metadata: {} },
      destinationFolderPaths,
    );
    if (freshSourcePath) {
      await pool.query(
        `UPDATE project_files SET metadata = metadata || jsonb_build_object('source_path', $2::text) WHERE id = $1`,
        [fileId, freshSourcePath],
      );
    }
    if (destinationFolderId !== null) {
      await pool.query(
        `DELETE FROM project_canvas_items
          WHERE project_id = $1 AND item_kind = 'file' AND item_id = $2`,
        [projectId, fileId],
      );
    }
    await persistHeuristicForFile(pool, fileId, destinationFolderId);
    await recordProjectActivity(pool, {
      projectId,
      actorUserId: scope.actorUserId,
      entityKind: "file",
      entityId: fileId,
      action: "moved",
      summary: `Moved file ${previous.name}`,
      metadata: {
        from_parent_folder_id: previous.parent_folder_id,
        to_parent_folder_id: destinationFolderId,
      },
    });
    moved.push(fileId);
    movedPaths.push({
      fileId,
      fromPath,
      toPath: freshSourcePath ?? previous.name,
      fromParentFolderId: previous.parent_folder_id,
    });
  }
  if (moved.length > 0) invalidateProjectContext(projectId);
  return { moved, movedPaths, skipped };
}

export interface MoveProjectFolderResult {
  folderId: string;
  name: string;
  parentFolderId: string | null;
  /** Pre-move parent, so a caller can revert the durable move after a workspace mirror conflict. */
  previousParentFolderId: string | null;
  restampedFiles: number;
  /** Canonical before/after folder paths so callers can mirror the move on a workspace filesystem. */
  movedPaths: { fromPath: string; toPath: string }[];
}

export async function moveProjectFolderForAgent(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  input: { folderId: string; destinationFolderId?: string | null },
): Promise<MoveProjectFolderResult> {
  const projectId = await requireCurrentProjectEditAccess(pool, scope);
  if (!isUuid(input.folderId)) throw new Error("folder_id must be a UUID");
  const destinationFolderId = normalizeOptionalUuid(input.destinationFolderId, "destination_folder_id");

  const client = await pool.connect();
  let result: MoveProjectFolderResult;
  try {
    await client.query("BEGIN");
    // Serialize folder moves per project: without this, two concurrent
    // reciprocal moves (A → B and B → A) can each validate against the
    // pre-move tree and commit an A ↔ B cycle.
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [
      `project-folder-move:${projectId}`,
    ]);
    result = await moveProjectFolderInTransaction(client as unknown as PgPool, scope, projectId, {
      folderId: input.folderId,
      destinationFolderId,
    });
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  invalidateProjectContext(projectId);
  return result;
}

async function moveProjectFolderInTransaction(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  projectId: string,
  input: { folderId: string; destinationFolderId: string | null },
): Promise<MoveProjectFolderResult> {
  const destinationFolderId = input.destinationFolderId;
  const before = await pool.query<{ name: string; parent_folder_id: string | null }>(
    `SELECT name, parent_folder_id::text FROM project_folders
      WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL`,
    [input.folderId, projectId],
  );
  const folder = before.rows[0];
  if (!folder) throw new NotFoundError("folder", input.folderId);
  if (destinationFolderId === input.folderId) throw new ValidationError("cannot move a folder into itself");
  if (destinationFolderId) {
    await requireFolderInProject(pool, projectId, destinationFolderId);
    await requireDestinationOutsideSubtree(pool, projectId, input.folderId, destinationFolderId);
  }
  if (folder.parent_folder_id === destinationFolderId) {
    return {
      folderId: input.folderId,
      name: folder.name,
      parentFolderId: destinationFolderId,
      previousParentFolderId: folder.parent_folder_id,
      restampedFiles: 0,
      movedPaths: [],
    };
  }
  const collision = await pool.query<{ id: string }>(
    `SELECT id::text FROM project_folders
      WHERE project_id = $1 AND parent_folder_id IS NOT DISTINCT FROM $2
        AND lower(name) = lower($3) AND deleted_at IS NULL AND id <> $4
      LIMIT 1`,
    [projectId, destinationFolderId, folder.name, input.folderId],
  );
  if (collision.rows[0]) {
    throw new ValidationError("a folder with this name already exists in the destination");
  }

  const fromPath = await resolveProjectFolderPath(pool, projectId, input.folderId);
  await pool.query(
    `UPDATE project_folders SET parent_folder_id = $1
      WHERE id = $2 AND project_id = $3 AND deleted_at IS NULL`,
    [destinationFolderId, input.folderId, projectId],
  );
  const toPath = await resolveProjectFolderPath(pool, projectId, input.folderId);
  if (destinationFolderId !== null) {
    await pool.query(
      `DELETE FROM project_canvas_items
        WHERE project_id = $1 AND item_kind = 'folder' AND item_id = $2`,
      [projectId, input.folderId],
    );
  }
  const restampedFiles = await restampSubtreeSourcePaths(pool, projectId, input.folderId);
  await recordProjectActivity(pool, {
    projectId,
    actorUserId: scope.actorUserId,
    entityKind: "folder",
    entityId: input.folderId,
    action: "moved",
    summary: `Moved folder ${folder.name}`,
    metadata: {
      from_parent_folder_id: folder.parent_folder_id,
      to_parent_folder_id: destinationFolderId,
    },
  });
  return {
    folderId: input.folderId,
    name: folder.name,
    parentFolderId: destinationFolderId,
    previousParentFolderId: folder.parent_folder_id,
    restampedFiles,
    movedPaths: fromPath && toPath ? [{ fromPath, toPath }] : [],
  };
}

async function requireDestinationOutsideSubtree(
  pool: PgPool,
  projectId: string,
  folderId: string,
  destinationFolderId: string,
): Promise<void> {
  const result = await pool.query<{ inside: boolean }>(
    `WITH RECURSIVE subtree(id) AS (
       SELECT id FROM project_folders
        WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL
       UNION ALL
       SELECT f.id FROM project_folders f
         JOIN subtree s ON f.parent_folder_id = s.id
        WHERE f.deleted_at IS NULL
     )
     SELECT EXISTS (SELECT 1 FROM subtree WHERE id = $3) AS inside`,
    [folderId, projectId, destinationFolderId],
  );
  if (result.rows[0]?.inside) throw new ValidationError("cannot move a folder into its own subtree");
}

/**
 * Every live file below the moved folder resolves to a new canonical path, so
 * the metadata.source_path stamp (the highest-precedence field in
 * project-file-path.ts) must be refreshed for the whole subtree, not just
 * direct children.
 */
export async function restampSubtreeSourcePaths(
  pool: Pick<PgPool, "query">,
  projectId: string,
  folderId: string,
): Promise<number> {
  const descendants = await pool.query<{ id: string; name: string; parent_folder_id: string | null }>(
    `WITH RECURSIVE subtree(id) AS (
       SELECT id FROM project_folders
        WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL
       UNION ALL
       SELECT f.id FROM project_folders f
         JOIN subtree s ON f.parent_folder_id = s.id
        WHERE f.deleted_at IS NULL
     )
     SELECT pf.id::text, pf.name, pf.parent_folder_id::text
       FROM project_files pf
      WHERE pf.project_id = $2 AND pf.deleted_at IS NULL
        AND pf.parent_folder_id IN (SELECT id FROM subtree)`,
    [folderId, projectId],
  );
  if (descendants.rows.length === 0) return 0;
  const freshPaths = await resolveProjectFilePaths(
    pool,
    projectId,
    descendants.rows.map((row) => ({
      id: row.id,
      name: row.name,
      parent_folder_id: row.parent_folder_id,
      metadata: {},
    })),
  );
  const ids: string[] = [];
  const paths: string[] = [];
  for (const row of descendants.rows) {
    const freshSourcePath = freshPaths.get(row.id);
    if (!freshSourcePath) continue;
    ids.push(row.id);
    paths.push(freshSourcePath);
  }
  if (ids.length === 0) return 0;
  await pool.query(
    `UPDATE project_files pf
        SET metadata = pf.metadata || jsonb_build_object('source_path', v.path)
       FROM (SELECT unnest($1::uuid[]) AS id, unnest($2::text[]) AS path) v
      WHERE pf.id = v.id AND pf.project_id = $3`,
    [ids, paths, projectId],
  );
  return ids.length;
}

export type ProjectItemKind = "file" | "folder";

export interface RenameProjectItemResult {
  kind: ProjectItemKind;
  id: string;
  name: string;
  /** Pre-rename name, so a caller can revert after a workspace mirror conflict. */
  previousName: string;
  /** Canonical before/after paths so callers can mirror the rename on a workspace filesystem. */
  movedPaths: { fromPath: string; toPath: string }[];
}

export async function renameProjectItemForAgent(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  input: { kind: ProjectItemKind; id: string; name: string },
): Promise<RenameProjectItemResult> {
  const projectId = await requireCurrentProjectEditAccess(pool, scope);
  if (!isUuid(input.id)) throw new Error("id must be a UUID");
  const name = validateName(input.name);

  if (input.kind === "folder") {
    const before = await pool.query<{ name: string; parent_folder_id: string | null }>(
      `SELECT name, parent_folder_id::text FROM project_folders WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL`,
      [input.id, projectId],
    );
    const previousFolder = before.rows[0];
    if (previousFolder === undefined) throw new Error("folder not found");
    const previousName = previousFolder.name;
    const fromPath = await resolveProjectFolderPath(pool, projectId, input.id);
    const result = await writeProjectItemName(
      pool,
      { projectId, kind: "folder", name, parentFolderId: previousFolder.parent_folder_id },
      () =>
        pool.query<{ id: string }>(
          `UPDATE project_folders SET name = $1
            WHERE id = $2 AND project_id = $3 AND deleted_at IS NULL
            RETURNING id::text`,
          [name, input.id, projectId],
        ),
    );
    if (!result.rows[0]) throw new Error("folder not found");
    const toPath = await resolveProjectFolderPath(pool, projectId, input.id);
    // Every descendant's canonical path changes with the folder name; the
    // stamps must follow so a write-time consumer never sees the old prefix.
    await restampSubtreeSourcePaths(pool, projectId, input.id);
    await recordProjectActivity(pool, {
      projectId,
      actorUserId: scope.actorUserId,
      entityKind: "folder",
      entityId: input.id,
      action: "renamed",
      summary: `Renamed folder to ${name}`,
    });
    invalidateProjectContext(projectId);
    return {
      kind: "folder",
      id: input.id,
      name,
      previousName,
      movedPaths: fromPath && toPath && fromPath !== toPath ? [{ fromPath, toPath }] : [],
    };
  }

  const before = await pool.query<{ name: string; parent_folder_id: string | null; metadata: unknown }>(
    `SELECT name, parent_folder_id::text, metadata FROM project_files
      WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL AND private_chat_id IS NULL`,
    [input.id, projectId],
  );
  const previous = before.rows[0];
  if (!previous) throw new Error("file not found");
  const beforePaths = await resolveProjectFilePaths(pool, projectId, [
    { id: input.id, name: previous.name, parent_folder_id: previous.parent_folder_id, metadata: previous.metadata },
  ]);
  const fromPath = beforePaths.get(input.id) ?? previous.name;
  const result = await writeProjectItemName(
    pool,
    { projectId, kind: "file", name, parentFolderId: previous.parent_folder_id },
    () =>
      pool.query<{ id: string; parent_folder_id: string | null }>(
        `UPDATE project_files SET name = $1
          WHERE id = $2 AND project_id = $3 AND deleted_at IS NULL
          RETURNING id::text, parent_folder_id::text`,
        [name, input.id, projectId],
      ),
  );
  const renamedFile = result.rows[0];
  if (!renamedFile) throw new Error("file not found");
  // Keep metadata.source_path (project-file-path.ts's highest-precedence
  // field) from going stale after the rename; empty metadata forces a fresh
  // folder-chain resolution instead of reusing the pre-rename value.
  const freshPaths = await resolveProjectFilePaths(pool, projectId, [
    { id: renamedFile.id, name, parent_folder_id: renamedFile.parent_folder_id, metadata: {} },
  ]);
  const freshSourcePath = freshPaths.get(renamedFile.id);
  if (freshSourcePath) {
    await pool.query(
      `UPDATE project_files SET metadata = metadata || jsonb_build_object('source_path', $2::text) WHERE id = $1`,
      [renamedFile.id, freshSourcePath],
    );
  }
  await recordProjectActivity(pool, {
    projectId,
    actorUserId: scope.actorUserId,
    entityKind: "file",
    entityId: input.id,
    action: "renamed",
    summary: `Renamed file to ${name}`,
  });
  invalidateProjectContext(projectId);
  const toPath = freshSourcePath ?? name;
  return {
    kind: "file",
    id: input.id,
    name,
    previousName: previous.name,
    movedPaths: fromPath !== toPath ? [{ fromPath, toPath }] : [],
  };
}

export interface ProjectFileFingerprint {
  fileId: string;
  name: string;
  sizeBytes: number | null;
  sha256: string | null;
  currentVersion: number | null;
}

export interface PreparedProjectFileMutation extends ProjectFileFingerprint {
  parentFolderId: string | null;
  workspacePath: string | null;
  deletedAt: string | null;
  storagePath: string | null;
  mimeType: string | null;
  purgeStartedAt: string | null;
}

export interface ProjectFileMutationAuthorization {
  operationId: string;
  receipt: string;
}

export interface ProjectFileMutationFilesystemProof {
  kind: "durable_only" | "workspace_deleted" | "workspace_restored";
  workspacePath: string | null;
  sizeBytes?: number;
  sha256?: string;
  beforeIdentity?: { dev: string; ino: string };
  afterIdentity?: { dev: string; ino: string };
  /** `ignored`: a Drive path the project ignores; the Drive file is its own and stays (Drive proofs only). */
  afterState?: "absent" | "ignored";
  /** `drive`: the worker changed the project Drive through its VM lease, which has no inode identity. */
  attestedBy?: "host" | "drive";
}

export interface AuthorizedProjectFileMutationInput {
  authorization: ProjectFileMutationAuthorization;
  filesystemProof: ProjectFileMutationFilesystemProof;
}

export interface HostProjectFileWorkspaceMutationExecution {
  filesystemProof: ProjectFileMutationFilesystemProof;
  compensate(): Promise<void>;
  finalize(): Promise<void>;
}

export interface DeletedProjectFile extends ProjectFileFingerprint {
  parentFolderId: string | null;
  kind: string;
  deletedAt: string;
  restoreAvailable: boolean;
  restoreUnavailableReason: ProjectFileRestoreConflictReason | null;
}

export class ProjectFileWorkspaceClientRequiredError extends WorkerError {
  constructor() {
    super(
      "workspace-origin file mutation requires the descriptor-bound project-files client",
      "PROJECT_FILE_WORKSPACE_CLIENT_REQUIRED",
      409,
    );
    this.name = "ProjectFileWorkspaceClientRequiredError";
  }
}

export class ProjectFileWorkspaceVerificationUnavailableError extends WorkerError {
  constructor() {
    super(
      "workspace-origin file mutation requires host-authoritative filesystem verification",
      "PROJECT_FILE_WORKSPACE_VERIFICATION_UNAVAILABLE",
      409,
    );
    this.name = "ProjectFileWorkspaceVerificationUnavailableError";
  }
}

export class ProjectFileMutationAuthorizationError extends WorkerError {
  constructor(message = "project-file mutation authorization is invalid or already consumed") {
    super(message, "PROJECT_FILE_MUTATION_AUTHORIZATION_INVALID", 403);
    this.name = "ProjectFileMutationAuthorizationError";
  }
}

export function requireDurableOnlyProjectFileMutation(target: PreparedProjectFileMutation): void {
  if (target.workspacePath) throw new ProjectFileWorkspaceClientRequiredError();
}

export async function listDeletedProjectFilesForAgent(
  pool: PgPool,
  scope: ProjectFileSyncScope,
): Promise<DeletedProjectFile[]> {
  return (await listDeletedProjectFilesPageForAgent(pool, scope)).files;
}

/** A folder one delete_folder removed (the top of that deletion), for restore_folder. */
export interface DeletedProjectFolder {
  folderId: string;
  parentFolderId: string | null;
  name: string;
  deletedAt: string;
  /** False while its parent folder is deleted too (restore the parent first) or once past retention. */
  restoreAvailable: boolean;
}

export interface DeletedProjectFilesPage {
  files: DeletedProjectFile[];
  /**
   * Paged with the files: a page is the next `limit` deletions, files and folders
   * together, newest first. A folder lists before the files its own delete took
   * (they share its `deleted_at`), so a large folder deletion's restore_folder row
   * is on the first page, not behind every file inside it.
   */
  deletedFolders: DeletedProjectFolder[];
  nextCursor: string | null;
}

type DeletionEntry = "folder" | "file";

/** Where the next page starts: just after this row in the newest-first order. */
interface DeletedFilesCursor {
  deletedAt: string;
  fileId: string;
  entry: DeletionEntry;
}

/** One deletion's place in the newest-first list; `sort_key` is its exact UTC time to the microsecond. */
interface DeletionOrderKey {
  id: string;
  deleted_at: string;
  sort_key: string;
  entry: DeletionEntry;
}

/**
 * Newest first, folders before files at the same time, then `id DESC` — the
 * order both queries' cursor predicates apply, so a page break matches the next page.
 */
function newestDeletionFirst(a: DeletionOrderKey, b: DeletionOrderKey): number {
  if (a.sort_key !== b.sort_key) return a.sort_key < b.sort_key ? 1 : -1;
  if (a.entry !== b.entry) return a.entry === "folder" ? -1 : 1;
  // A uuid's text order is its byte order, which is how Postgres compares uuids.
  return a.id === b.id ? 0 : a.id < b.id ? 1 : -1;
}

const DELETION_SORT_KEY_SQL = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISSUS')`;

/** Cursor params `$2`–`$4` for both deletion queries. */
const deletedFilesCursorParams = (cursor: DeletedFilesCursor | null) => [
  cursor?.deletedAt ?? null,
  cursor?.fileId ?? null,
  cursor?.entry ?? null,
];

async function listDeletedFolderRoots(
  pool: PgPool,
  projectId: string,
  cursor: DeletedFilesCursor | null,
  take: number,
) {
  // A deletion's top folder is one whose parent was not deleted by the same call.
  const result = await pool.query<{
    id: string;
    parent_folder_id: string | null;
    name: string;
    deleted_at: string;
    sort_key: string;
    entry: "folder";
    parent_live: boolean;
  }>(
    `SELECT f.id::text, f.parent_folder_id::text, f.name, f.deleted_at::text,
            ${DELETION_SORT_KEY_SQL("f.deleted_at")} AS sort_key, 'folder' AS entry,
            (f.parent_folder_id IS NULL OR parent.deleted_at IS NULL) AS parent_live
       FROM project_folders f
       LEFT JOIN project_folders parent ON parent.id = f.parent_folder_id
      WHERE f.project_id = $1 AND f.deleted_at IS NOT NULL
        AND (parent.deleted_at IS NULL OR parent.deleted_at <> f.deleted_at)
        AND ($2::timestamptz IS NULL OR f.deleted_at < $2::timestamptz
             OR (f.deleted_at = $2::timestamptz AND $4::text = 'folder' AND f.id < $3::uuid))
      ORDER BY f.deleted_at DESC, f.id DESC
      LIMIT $5`,
    [projectId, ...deletedFilesCursorParams(cursor), take],
  );
  return result.rows;
}

export async function listDeletedProjectFilesPageForAgent(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  input: { cursor?: string; limit?: number } = {},
): Promise<DeletedProjectFilesPage> {
  const projectId = await requireCurrentProjectEditAccess(pool, scope);
  const cursor = decodeDeletedFilesCursor(input.cursor);
  const limit = Math.min(MAX_DELETED_FILES_PAGE_SIZE, Math.max(1, input.limit ?? DEFAULT_DELETED_FILES_PAGE_SIZE));
  const result = await pool.query<{
    id: string;
    parent_folder_id: string | null;
    name: string;
    kind: string;
    size_bytes: number | string | null;
    checksum_sha256: string | null;
    version_number: number | null;
    deleted_at: string;
    sort_key: string;
    entry: "file";
    parent_deleted: boolean;
    active_name_collision: boolean;
    storage_path: string | null;
    purge_started_at: string | null;
  }>(
    `SELECT pf.id::text, pf.parent_folder_id::text, pf.name, pf.kind,
            COALESCE(pfv.size_bytes, pf.size_bytes) AS size_bytes,
            pfv.checksum_sha256, pfv.version_number, pf.deleted_at::text,
            ${DELETION_SORT_KEY_SQL("pf.deleted_at")} AS sort_key, 'file' AS entry,
            (pf.parent_folder_id IS NOT NULL AND parent.id IS NULL) AS parent_deleted,
            EXISTS (
              SELECT 1 FROM project_files active
               WHERE active.project_id = pf.project_id
                 AND active.deleted_at IS NULL
                 AND active.id <> pf.id
                 AND active.parent_folder_id IS NOT DISTINCT FROM pf.parent_folder_id
                 AND lower(active.name) = lower(pf.name)
            ) AS active_name_collision,
            pfv.storage_path, pf.purge_started_at::text
       FROM project_files pf
       LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
       LEFT JOIN project_folders parent ON parent.id = pf.parent_folder_id
      WHERE pf.project_id = $1 AND pf.deleted_at IS NOT NULL AND pf.private_chat_id IS NULL
        AND ($2::timestamptz IS NULL OR pf.deleted_at < $2::timestamptz
             OR (pf.deleted_at = $2::timestamptz AND ($4::text = 'folder' OR pf.id < $3::uuid)))
      ORDER BY pf.deleted_at DESC, pf.id DESC
      LIMIT $5`,
    [projectId, ...deletedFilesCursorParams(cursor), limit + 1],
  );
  const folderRows = await listDeletedFolderRoots(pool, projectId, cursor, limit + 1);
  // Each query returns up to limit + 1 rows past the cursor, so the newest `limit` of both together is this page.
  const page = [...result.rows, ...folderRows].sort(newestDeletionFirst).slice(0, limit);
  const onPage = new Set(page.map((row) => row.id));
  const pageRows = result.rows.filter((row) => onPage.has(row.id));
  const files = pageRows.map((row) => {
    const sizeBytes = normalizeSize(row.size_bytes);
    const hasDurableChecksum = typeof row.checksum_sha256 === "string" && /^[a-f0-9]{64}$/i.test(row.checksum_sha256);
    const expired = Boolean(row.purge_started_at) || isExpiredTombstone(row.deleted_at);
    const reason: ProjectFileRestoreConflictReason | null = expired
      ? "expired_tombstone"
      : row.parent_deleted
        ? "parent_folder_deleted"
        : row.active_name_collision
          ? "active_name_collision"
          : !row.storage_path || row.version_number === null || sizeBytes === null || !hasDurableChecksum
            ? "durable_version_unavailable"
            : null;
    return {
      fileId: row.id,
      parentFolderId: row.parent_folder_id,
      name: row.name,
      kind: row.kind,
      sizeBytes,
      sha256: row.checksum_sha256,
      currentVersion: row.version_number,
      deletedAt: row.deleted_at,
      restoreAvailable: reason === null,
      restoreUnavailableReason: reason,
    };
  });
  const deletedFolders = folderRows
    .filter((row) => onPage.has(row.id))
    .map((row) => ({
      folderId: row.id,
      parentFolderId: row.parent_folder_id,
      name: row.name,
      deletedAt: row.deleted_at,
      restoreAvailable: row.parent_live && !isExpiredTombstone(row.deleted_at),
    }));
  const last = page.at(-1);
  return {
    files,
    deletedFolders,
    nextCursor:
      result.rows.length + folderRows.length > limit && last
        ? encodeDeletedFilesCursor({ deletedAt: last.deleted_at, fileId: last.id, entry: last.entry })
        : null,
  };
}

export async function prepareProjectFileDeleteForAgent(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  input: ProjectFileFingerprint,
): Promise<PreparedProjectFileMutation> {
  const projectId = await requireCurrentProjectDeleteAccess(pool, scope);
  if (!isUuid(input.fileId)) throw new Error("file_id must be a UUID");
  const before = await loadMutationTarget(pool, projectId, input.fileId, false);
  if (!before) throw new NotFoundError("file", input.fileId);
  assertFingerprint(before, input);
  return before;
}

export async function authorizePreparedProjectFileMutation(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  operation: "delete" | "restore",
  target: PreparedProjectFileMutation,
): Promise<ProjectFileMutationAuthorization> {
  if (!scope.sessionId || !isUuid(scope.sessionId)) throw new ProjectFileMutationAuthorizationError();
  const projectId =
    operation === "delete"
      ? await requireCurrentProjectDeleteAccess(pool, scope)
      : await requireCurrentProjectEditAccess(pool, scope);
  const receipt = randomBytes(32).toString("base64url");
  const receiptHash = createHash("sha256").update(receipt).digest("hex");
  const descriptor = mutationDescriptor(target);
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO project_file_mutation_operations
       (session_id, project_id, file_id, operation, workspace_path, descriptor,
        expected_deleted_at, receipt_hash, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, NOW() + ($9::integer * INTERVAL '1 millisecond'))
     RETURNING id::text`,
    [
      scope.sessionId,
      projectId,
      target.fileId,
      operation,
      target.workspacePath,
      JSON.stringify(descriptor),
      target.deletedAt,
      receiptHash,
      PROJECT_FILE_MUTATION_OPERATION_TTL_MS,
    ],
  );
  const operationId = inserted.rows[0]?.id;
  if (!operationId) throw new ProjectFileMutationAuthorizationError("failed to authorize project-file mutation");
  return { operationId, receipt };
}

async function commitProjectFileDelete(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  input: ProjectFileFingerprint,
  authority?: DescriptorBoundSandboxBrokerAuthority,
  authorized?: AuthorizedProjectFileMutationInput,
): Promise<{ fileId: string; name: string; deletedAt: string; workspacePath: string | null }> {
  const projectId = await requireCurrentProjectDeleteAccess(pool, scope);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const queryable = client as unknown as PgPool;
    const before = await loadMutationTarget(queryable, projectId, input.fileId, false, true);
    if (!before) throw new NotFoundError("file", input.fileId);
    assertFingerprint(before, input);
    requireLockedProjectFileMutationAuthority(before, authority);
    if (authority === DESCRIPTOR_BOUND_SANDBOX_BROKER_AUTHORITY) {
      await verifyAuthorizedMutation(queryable, scope, projectId, "delete", before, authorized);
      // Migration 196 fences `project_files` in shared workspace mode until a
      // crash-safe filesystem + DB dual-write exists. This caller is that
      // protocol: the broker has already removed the workspace bytes and proved
      // it, and restores them if this transaction fails. Admitting it here — and
      // only after its one-shot authorization verifies — keeps the projector the
      // sole unverified writer while letting an approved delete complete.
      await authorizeWorkspaceSyncProjection(client);
    }
    const updated = await client.query<{ deleted_at: string }>(
      `UPDATE project_files
        SET deleted_at = NOW(),
            metadata = metadata || jsonb_build_object($3::text, $4::text)
      WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL
        AND name = $5
        AND (
          (current_version_id IS NULL AND $8::integer IS NULL
            AND size_bytes IS NOT DISTINCT FROM $6::bigint
            AND $7::text IS NULL)
          OR EXISTS (
            SELECT 1 FROM project_file_versions expected
             WHERE expected.id = project_files.current_version_id
               AND expected.size_bytes IS NOT DISTINCT FROM $6::bigint
               AND expected.checksum_sha256 IS NOT DISTINCT FROM $7::text
               AND expected.version_number IS NOT DISTINCT FROM $8::integer
          )
        )
      RETURNING deleted_at::text`,
      [
        input.fileId,
        projectId,
        WORKSPACE_DELETE_AUTHORITY_METADATA_KEY,
        WORKSPACE_DELETE_AUTHORITY.user,
        input.name,
        input.sizeBytes,
        input.sha256,
        input.currentVersion,
      ],
    );
    const deletedAt = updated.rows[0]?.deleted_at;
    if (!deletedAt) throw new ProjectFileMutationError("stale_fingerprint", "file changed before deletion");
    if (authorized) await consumeAuthorizedMutation(queryable, authorized);
    await recordProjectActivity(queryable, {
      projectId,
      actorUserId: scope.actorUserId,
      entityKind: "file",
      entityId: input.fileId,
      action: "deleted",
      summary: `Deleted file ${before.name}`,
      metadata: { fingerprint: input, deleted_at: deletedAt },
    });
    await client.query("COMMIT");
    invalidateProjectContext(projectId);
    return { fileId: input.fileId, name: before.name, deletedAt, workspacePath: before.workspacePath };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function commitProjectFileDeleteForAgent(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  input: ProjectFileFingerprint,
): Promise<{ fileId: string; name: string; deletedAt: string; workspacePath: string | null }> {
  return commitProjectFileDelete(pool, scope, input);
}

export async function prepareProjectFileRestoreForAgent(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  input: { fileId: string; expectedDeletedAt: string },
): Promise<PreparedProjectFileMutation> {
  const projectId = await requireCurrentProjectEditAccess(pool, scope);
  if (!isUuid(input.fileId)) throw new ValidationError("file_id must be a UUID");
  const target = await loadMutationTarget(pool, projectId, input.fileId, true);
  if (!target) throw new NotFoundError("deleted file", input.fileId);
  if (target.deletedAt !== input.expectedDeletedAt) {
    throw new ProjectFileMutationError("stale_tombstone", "deleted file changed after it was inspected");
  }
  await assertRestoreAvailable(pool, projectId, target);
  return target;
}

async function commitProjectFileRestore(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  input: { fileId: string; expectedDeletedAt: string },
  authority?: DescriptorBoundSandboxBrokerAuthority,
  authorized?: AuthorizedProjectFileMutationInput,
): Promise<PreparedProjectFileMutation> {
  const projectId = await requireCurrentProjectEditAccess(pool, scope);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const queryable = client as unknown as PgPool;
    const target = await loadMutationTarget(queryable, projectId, input.fileId, true, true);
    if (!target) throw new NotFoundError("deleted file", input.fileId);
    if (target.deletedAt !== input.expectedDeletedAt) {
      throw new ProjectFileMutationError("stale_tombstone", "deleted file changed after it was inspected");
    }
    requireLockedProjectFileMutationAuthority(target, authority);
    if (authority === DESCRIPTOR_BOUND_SANDBOX_BROKER_AUTHORITY) {
      await verifyAuthorizedMutation(queryable, scope, projectId, "restore", target, authorized);
      // Same dual-write protocol as delete, inverted: the broker has already
      // written the workspace bytes back and proved it. Undo must be admitted
      // wherever delete is, or an approved deletion becomes irreversible.
      await authorizeWorkspaceSyncProjection(client);
    }
    await assertRestoreAvailable(queryable, projectId, target);
    if (target.parentFolderId) {
      // Revive any tombstoned ancestor folders so the restored file is
      // reachable — restoring into an invisible subtree would recreate the
      // live-but-unreachable-row bug the parent check exists to prevent.
      // The walk goes to the root at any depth; UNION drops a folder already
      // walked, so a parent loop ends the walk instead of repeating it.
      await client.query(
        `WITH RECURSIVE chain(id, parent_folder_id) AS (
           SELECT id, parent_folder_id FROM project_folders WHERE id = $1 AND project_id = $2
           UNION
           SELECT f.id, f.parent_folder_id
             FROM project_folders f JOIN chain c ON f.id = c.parent_folder_id
            WHERE f.project_id = $2
         )
         UPDATE project_folders SET deleted_at = NULL
          WHERE project_id = $2 AND deleted_at IS NOT NULL AND id IN (SELECT id FROM chain)`,
        [target.parentFolderId, projectId],
      );
    }
    const updated = await client.query<{ id: string }>(
      `UPDATE project_files
        SET deleted_at = NULL,
            metadata = metadata - $4
      WHERE id = $1 AND project_id = $2 AND deleted_at::text = $3
      RETURNING id::text`,
      [input.fileId, projectId, input.expectedDeletedAt, WORKSPACE_DELETE_AUTHORITY_METADATA_KEY],
    );
    if (!updated.rows[0]) {
      throw new ProjectFileMutationError("stale_tombstone", "deleted file changed before restore");
    }
    if (authorized) await consumeAuthorizedMutation(queryable, authorized);
    await recordProjectActivity(queryable, {
      projectId,
      actorUserId: scope.actorUserId,
      entityKind: "file",
      entityId: input.fileId,
      action: "updated",
      summary: `Restored file ${target.name}`,
      metadata: { deleted_at: input.expectedDeletedAt, version: target.currentVersion },
    });
    await client.query("COMMIT");
    invalidateProjectContext(projectId);
    return { ...target, deletedAt: null };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (projectItemNameTakenKind(error) === "file") {
      throw new ProjectFileMutationError("active_name_collision", "an active file already uses this name");
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function commitProjectFileRestoreForAgent(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  input: { fileId: string; expectedDeletedAt: string },
): Promise<PreparedProjectFileMutation> {
  return commitProjectFileRestore(pool, scope, input);
}

/**
 * Trusted commit closures for the authenticated sandbox broker's internal
 * prepare/filesystem/commit protocol. The identity capability is module-private
 * and cannot be supplied through request JSON or a direct host call.
 */
export const descriptorBoundSandboxBrokerProjectFileCommitter = Object.freeze({
  commitDelete: (
    pool: PgPool,
    scope: ProjectFileSyncScope,
    input: ProjectFileFingerprint,
    authorized: AuthorizedProjectFileMutationInput,
  ) => commitProjectFileDelete(pool, scope, input, DESCRIPTOR_BOUND_SANDBOX_BROKER_AUTHORITY, authorized),
  commitRestore: (
    pool: PgPool,
    scope: ProjectFileSyncScope,
    input: { fileId: string; expectedDeletedAt: string },
    authorized: AuthorizedProjectFileMutationInput,
  ) => commitProjectFileRestore(pool, scope, input, DESCRIPTOR_BOUND_SANDBOX_BROKER_AUTHORITY, authorized),
});

function requireLockedProjectFileMutationAuthority(
  target: PreparedProjectFileMutation,
  authority: DescriptorBoundSandboxBrokerAuthority | undefined,
): void {
  if (target.workspacePath && authority !== DESCRIPTOR_BOUND_SANDBOX_BROKER_AUTHORITY) {
    throw new ProjectFileWorkspaceClientRequiredError();
  }
}

interface StoredMutationOperation {
  id: string;
  session_id: string;
  project_id: string;
  file_id: string;
  operation: "delete" | "restore";
  workspace_path: string | null;
  descriptor: unknown;
  expected_deleted_at: string | null;
  receipt_hash: string;
  expires_at: string;
  consumed_at: string | null;
}

async function verifyAuthorizedMutation(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  projectId: string,
  operation: "delete" | "restore",
  target: PreparedProjectFileMutation,
  authorized: AuthorizedProjectFileMutationInput | undefined,
): Promise<void> {
  if (!authorized || !scope.sessionId || !isUuid(authorized.authorization.operationId)) {
    throw new ProjectFileMutationAuthorizationError();
  }
  const result = await pool.query<StoredMutationOperation>(
    `SELECT id::text, session_id::text, project_id::text, file_id::text, operation,
            workspace_path, descriptor, expected_deleted_at::text, receipt_hash,
            expires_at::text, consumed_at::text
       FROM project_file_mutation_operations
      WHERE id = $1
      FOR UPDATE`,
    [authorized.authorization.operationId],
  );
  const stored = result.rows[0];
  const receiptHash = createHash("sha256").update(authorized.authorization.receipt).digest("hex");
  if (
    !stored ||
    stored.consumed_at !== null ||
    Date.parse(stored.expires_at) <= Date.now() ||
    stored.receipt_hash !== receiptHash ||
    stored.session_id !== scope.sessionId ||
    stored.project_id !== projectId ||
    stored.file_id !== target.fileId ||
    stored.operation !== operation ||
    stored.workspace_path !== target.workspacePath ||
    stored.expected_deleted_at !== target.deletedAt ||
    !sameMutationDescriptor(stored.descriptor, target) ||
    !isValidFilesystemProof(operation, target, authorized.filesystemProof)
  ) {
    throw new ProjectFileMutationAuthorizationError();
  }
}

async function consumeAuthorizedMutation(pool: PgPool, authorized: AuthorizedProjectFileMutationInput): Promise<void> {
  const consumed = await pool.query<{ id: string }>(
    `UPDATE project_file_mutation_operations
        SET consumed_at = NOW(), filesystem_proof = $2::jsonb
      WHERE id = $1 AND consumed_at IS NULL AND expires_at > NOW()
      RETURNING id::text`,
    [authorized.authorization.operationId, JSON.stringify(authorized.filesystemProof)],
  );
  if (!consumed.rows[0]) throw new ProjectFileMutationAuthorizationError();
}

function mutationDescriptor(target: PreparedProjectFileMutation): Record<string, unknown> {
  return {
    fileId: target.fileId,
    name: target.name,
    sizeBytes: target.sizeBytes,
    sha256: target.sha256,
    currentVersion: target.currentVersion,
    workspacePath: target.workspacePath,
    deletedAt: target.deletedAt,
  };
}

function normalizeJson(value: unknown): unknown {
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value;
}

function sameMutationDescriptor(value: unknown, target: PreparedProjectFileMutation): boolean {
  const normalized = normalizeJson(value);
  if (!normalized || typeof normalized !== "object") return false;
  const descriptor = normalized as Record<string, unknown>;
  const expected = mutationDescriptor(target);
  return Object.entries(expected).every(([key, expectedValue]) => descriptor[key] === expectedValue);
}

function isValidFilesystemProof(
  operation: "delete" | "restore",
  target: PreparedProjectFileMutation,
  proof: ProjectFileMutationFilesystemProof,
): boolean {
  if (proof.workspacePath !== target.workspacePath) return false;
  if (!target.workspacePath) return proof.kind === "durable_only";
  if (proof.attestedBy !== "host" && proof.attestedBy !== "drive") return false;
  if (proof.sizeBytes !== target.sizeBytes || proof.sha256?.toLowerCase() !== target.sha256?.toLowerCase())
    return false;
  if (operation === "delete") {
    return (
      proof.kind === "workspace_deleted" &&
      (proof.afterState === "absent" || (proof.afterState === "ignored" && proof.attestedBy === "drive"))
    );
  }
  return proof.kind === "workspace_restored" && (proof.attestedBy === "drive" || isFileIdentity(proof.afterIdentity));
}

function isFileIdentity(value: { dev: string; ino: string } | undefined): boolean {
  return Boolean(value && /^\d+$/.test(value.dev) && /^\d+$/.test(value.ino));
}

async function loadMutationTarget(
  pool: PgPool,
  projectId: string,
  fileId: string,
  deleted: boolean,
  lock = false,
): Promise<PreparedProjectFileMutation | null> {
  const result = await pool.query<{
    id: string;
    parent_folder_id: string | null;
    name: string;
    size_bytes: number | string | null;
    checksum_sha256: string | null;
    version_number: number | null;
    deleted_at: string | null;
    storage_path: string | null;
    mime_type: string | null;
    purge_started_at: string | null;
    metadata: unknown;
  }>(
    `SELECT pf.id::text, pf.parent_folder_id::text, pf.name,
            COALESCE(pfv.size_bytes, pf.size_bytes) AS size_bytes,
            pfv.checksum_sha256, pfv.version_number, pf.deleted_at::text,
            pfv.storage_path, pf.mime_type, pf.purge_started_at::text, pf.metadata
       FROM project_files pf
       LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
      WHERE pf.id = $1 AND pf.project_id = $2 AND pf.private_chat_id IS NULL
        AND pf.deleted_at IS ${deleted ? "NOT NULL" : "NULL"}
      ${lock ? "FOR UPDATE OF pf" : ""}`,
    [fileId, projectId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const origin = readWorkspaceSyncOrigin(row.metadata);
  return {
    fileId: row.id,
    parentFolderId: row.parent_folder_id,
    name: row.name,
    sizeBytes: normalizeSize(row.size_bytes),
    sha256: row.checksum_sha256,
    currentVersion: row.version_number,
    workspacePath: origin?.sourcePath ?? null,
    deletedAt: row.deleted_at,
    storagePath: row.storage_path,
    mimeType: row.mime_type,
    purgeStartedAt: row.purge_started_at,
  };
}

function assertFingerprint(actual: PreparedProjectFileMutation, expected: ProjectFileFingerprint): void {
  if (
    actual.fileId !== expected.fileId ||
    actual.name !== expected.name ||
    actual.sizeBytes !== expected.sizeBytes ||
    actual.sha256 !== expected.sha256 ||
    actual.currentVersion !== expected.currentVersion
  ) {
    throw new ProjectFileMutationError("stale_fingerprint", "file changed after it was inspected");
  }
}

async function assertRestoreAvailable(
  pool: PgPool,
  projectId: string,
  target: PreparedProjectFileMutation,
): Promise<void> {
  if (!target.deletedAt || target.purgeStartedAt || isExpiredTombstone(target.deletedAt)) {
    throw new ProjectFileMutationError("expired_tombstone", "deleted file is outside the restore window");
  }
  if (
    !target.storagePath ||
    target.currentVersion === null ||
    !target.sha256 ||
    !/^[a-f0-9]{64}$/i.test(target.sha256) ||
    target.sizeBytes === null
  ) {
    throw new ProjectFileMutationError("durable_version_unavailable", "durable file version is unavailable");
  }
  if (target.parentFolderId) {
    // A tombstoned ancestor chain is revived by the restore commit, so only a
    // missing folder row — or a revival that would collide with a live
    // same-named sibling folder — blocks the restore. Without this, deleting a
    // folder over tombstoned files made those tombstones unrestorable. The walk
    // goes to the root at any depth; UNION ends it at a parent loop, and a chain
    // that never reaches a root counts as broken.
    const chain = await pool.query<{
      id: string;
      parent_folder_id: string | null;
      revive_collision: boolean;
    }>(
      `WITH RECURSIVE chain(id, parent_folder_id, name, deleted) AS (
         SELECT id, parent_folder_id, name, deleted_at IS NOT NULL
           FROM project_folders WHERE id = $1 AND project_id = $2
         UNION
         SELECT f.id, f.parent_folder_id, f.name, f.deleted_at IS NOT NULL
           FROM project_folders f JOIN chain c ON f.id = c.parent_folder_id
          WHERE f.project_id = $2
       )
       SELECT c.id::text, c.parent_folder_id::text,
              (c.deleted AND EXISTS (
                SELECT 1 FROM project_folders sibling
                 WHERE sibling.project_id = $2 AND sibling.deleted_at IS NULL AND sibling.id <> c.id
                   AND sibling.parent_folder_id IS NOT DISTINCT FROM c.parent_folder_id
                   AND lower(sibling.name) = lower(c.name)
              )) AS revive_collision
         FROM chain c`,
      [target.parentFolderId, projectId],
    );
    const ids = new Set(chain.rows.map((row) => row.id));
    const broken =
      !chain.rows.some((row) => row.parent_folder_id === null) ||
      chain.rows.some((row) => row.parent_folder_id !== null && !ids.has(row.parent_folder_id));
    if (broken) {
      throw new ProjectFileMutationError("parent_folder_deleted", "parent folder no longer exists");
    }
    if (chain.rows.some((row) => row.revive_collision)) {
      throw new ProjectFileMutationError(
        "parent_folder_deleted",
        "a live folder already uses a deleted parent folder's name",
      );
    }
  }
  const collision = await pool.query<{ id: string }>(
    `SELECT id::text FROM project_files
      WHERE project_id = $1 AND deleted_at IS NULL AND id <> $2
        AND parent_folder_id IS NOT DISTINCT FROM $3
        AND lower(name) = lower($4)
      LIMIT 1`,
    [projectId, target.fileId, target.parentFolderId, target.name],
  );
  if (collision.rows[0]) {
    throw new ProjectFileMutationError("active_name_collision", "an active file already uses this name");
  }
}

function encodeDeletedFilesCursor(cursor: DeletedFilesCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeDeletedFilesCursor(raw: string | undefined): DeletedFilesCursor | null {
  if (!raw) return null;
  try {
    const decoded = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Record<string, unknown>;
    if (
      typeof decoded.deletedAt !== "string" ||
      !Number.isFinite(Date.parse(decoded.deletedAt)) ||
      typeof decoded.fileId !== "string" ||
      !isUuid(decoded.fileId) ||
      (decoded.entry !== "folder" && decoded.entry !== "file")
    ) {
      throw new Error("invalid deleted-files cursor");
    }
    return { deletedAt: decoded.deletedAt, fileId: decoded.fileId, entry: decoded.entry };
  } catch {
    throw new ValidationError("invalid deleted-files cursor");
  }
}

function normalizeSize(value: number | string | null): number | null {
  const parsed = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export async function deleteProjectFolderForAgent(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  input: {
    folderId: string;
    /** The folder's `fingerprint` from list_project_tree; a delete of anything else refuses with `stale_fingerprint`. */
    expectedFingerprint: string;
    /** The project Drive (project VM), changed only after the access check and folder lookup pass. */
    drive?: FilesDriveWrite | null;
  },
): Promise<{ folderId: string } & ProjectFolderTreeDeleteResult> {
  const projectId = await requireCurrentProjectDeleteAccess(pool, scope);
  if (!isUuid(input.folderId)) throw new Error("folder_id must be a UUID");
  const before = await pool.query<{ name: string }>(
    `SELECT name FROM project_folders
      WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL`,
    [input.folderId, projectId],
  );
  const folder = before.rows[0];
  if (!folder) throw new Error("folder not found");

  // The folder goes with everything inside it, exactly as a Files-tab delete:
  // the files stay restorable through list_deleted_files / restore_file.
  const deleted = await deleteProjectFolderTree(pool, {
    projectId,
    folderId: input.folderId,
    drive: input.drive ?? null,
    expectedFingerprint: input.expectedFingerprint,
  });
  await recordProjectActivity(pool, {
    projectId,
    actorUserId: scope.actorUserId,
    entityKind: "folder",
    entityId: input.folderId,
    action: "deleted",
    summary: `Deleted folder ${folder.name}`,
  });
  invalidateProjectContext(projectId);
  return { folderId: input.folderId, ...deleted };
}

/** Undo a delete_folder: the folder and exactly what that delete took, as a Files-tab restore. */
export async function restoreProjectFolderForAgent(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  /** `expectedDeletedAt` is the deletedFolders row's deletedAt: only that deletion comes back. */
  input: { folderId: string; expectedDeletedAt: string; drive: FilesDriveWrite | null },
): Promise<{ folderId: string; restoredFolders: number; restoredFiles: number }> {
  const projectId = await requireCurrentProjectEditAccess(pool, scope);
  if (!isUuid(input.folderId)) throw new Error("folder_id must be a UUID");
  const restored = await restoreProjectFolderTree(pool, {
    projectId,
    folderId: input.folderId,
    expectedDeletedAt: input.expectedDeletedAt,
    drive: input.drive,
  });
  await recordProjectActivity(pool, {
    projectId,
    actorUserId: scope.actorUserId,
    entityKind: "folder",
    entityId: input.folderId,
    action: "updated",
    summary: `Restored folder ${restored.name}`,
  });
  invalidateProjectContext(projectId);
  return {
    folderId: input.folderId,
    restoredFolders: restored.restoredFolders,
    restoredFiles: restored.restoredFiles,
  };
}

function validateName(raw: unknown): string {
  const sanitized = validateProjectFileName(raw);
  if (sanitized.length > MAX_NAME_LENGTH) throw new ValidationError(`name must be ≤${MAX_NAME_LENGTH} characters`);
  return sanitized;
}

function normalizeOptionalUuid(raw: string | null | undefined, field: string): string | null {
  if (raw == null) return null;
  if (!isUuid(raw)) throw new Error(`${field} must be a UUID`);
  return raw;
}

async function requireFolderInProject(pool: PgPool, projectId: string, folderId: string): Promise<void> {
  const result = await pool.query<{ id: string }>(
    `SELECT id FROM project_folders
      WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL`,
    [folderId, projectId],
  );
  if (!result.rows[0]) throw new Error("folder not found in this project");
}
