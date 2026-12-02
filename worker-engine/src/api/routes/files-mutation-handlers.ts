import { createHash } from "node:crypto";
import { closeSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { posix } from "node:path";
import { CHAT_ATTACHMENT_UPLOAD_PURPOSE } from "@/agent/chat-attachment-contract.ts";
import { DIRECTORY_OPEN_FLAGS, openFileForReadAt, unlinkFileAt, writeFileExclusiveAt } from "@/agent/directory-fd.ts";
import {
  normalizeWorkspaceEventPath,
  resolveClaimedWorkspaceMode,
  resolveProjectWorkspacePath,
  resolveWorkspacePathForTask,
} from "@/agent/workspace.ts";
import {
  readWorkspaceSyncOrigin,
  WORKSPACE_DELETE_AUTHORITY,
  WORKSPACE_DELETE_AUTHORITY_METADATA_KEY,
  type WorkspaceSyncOrigin,
} from "@/agent/workspace-deletion-contract.ts";
import { maxWorkspaceSyncFileBytes } from "@/agent/workspace-sync.ts";
import { admitWorkspaceModelLifecycleWrite } from "@/agent/workspace-sync-admission.ts";
import type { ProjectAccessContext } from "@/api/middleware/project-access.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { invalidateProjectContext } from "@/project-context/project-context-helpers.ts";
import {
  type FilesDriveWrite,
  isProjectFilesWriteOnDrive,
  listDriveExpectedPaths,
  openFilesWrite,
  renameFilesRowThen,
  resolveFilesRowDrivePath,
} from "@/project-files/drive-write-through.ts";
import { FileRestoreConflictError } from "@/project-files/file-restore-conflict.ts";
import { persistHeuristicForFile } from "@/project-files/folder-heuristic.ts";
import { requireProjectItemNameFree, writeProjectItemName } from "@/project-files/project-item-name-taken.ts";
import { queueUploadCleanupForFile } from "@/project-files/upload-chunks.ts";
import { recordProjectActivity } from "@/projects/collaboration.ts";
import { refuseExternalTalentDelete } from "@/projects/external-talent-access.ts";
import { NotFoundError, ValidationError, WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import { type FileRow, validateName, validateOptionalUuid } from "./files-helpers.ts";

type FileIdFromUrl = (req: Request) => string;
type LoadFile = (fileId: string, viewerUserId?: string | null) => Promise<FileRow | null>;

interface FileMutationHandlersDeps {
  pool: PgPool;
  fileIdFromUrl: FileIdFromUrl;
  loadFile: LoadFile;
  artifactsRoot?: string;
  storage?: StorageDriver;
  closeWorkspaceRoot?: CloseWorkspaceRoot;
  unlinkWorkspaceEntry?: UnlinkWorkspaceEntry;
}

interface LockedFileDeletion {
  id: string;
  project_id: string;
  parent_folder_id: string | null;
  name: string;
  deleted_at: string | null;
  purge_started_at: string | null;
  metadata: unknown;
  purpose: string | null;
  current_storage_path: string | null;
  current_size_bytes: number | string | null;
  current_checksum_sha256: string | null;
  mime_type: string | null;
  upload_status?: string;
}

type Queryable = Pick<PgPool, "query">;
type CloseWorkspaceRoot = (root: FileHandle) => Promise<void>;
type UnlinkWorkspaceEntry = (rootFd: number, relativePath: string) => boolean;

export const WORKSPACE_LIFECYCLE_PARTIAL_STATE_ERROR_CODE = "WORKSPACE_LIFECYCLE_PARTIAL_STATE";

const log = createLogger("files-workspace-lifecycle");

export function createFileMutationHandlers({
  pool,
  fileIdFromUrl,
  loadFile,
  artifactsRoot,
  storage = getStorageDriver(),
  closeWorkspaceRoot = (root) => root.close(),
  unlinkWorkspaceEntry = unlinkFileAt,
}: FileMutationHandlersDeps) {
  async function updateFile(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const fileId = fileIdFromUrl(req);
    const previous = await loadFile(fileId, ctx.userId);
    if (!previous || previous.project_id !== ctx.projectId || previous.deleted_at)
      throw new NotFoundError("file", fileId);
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const sets: string[] = [];
    const params: unknown[] = [];

    if (body.name !== undefined) {
      params.push(validateName(body.name));
      sets.push(`name = $${params.length}`);
    }
    if (body.purpose !== undefined) {
      const v = body.purpose;
      if (v !== null && typeof v !== "string") throw new ValidationError("purpose must be string or null");
      if (typeof v === "string" && v.length > 2000) throw new ValidationError("purpose must be ≤2000 characters");
      params.push(v);
      sets.push(`purpose = $${params.length}`);
    }
    if (body.agent_context !== undefined) {
      const v = body.agent_context;
      if (v !== null && typeof v !== "string") throw new ValidationError("agent_context must be string or null");
      if (typeof v === "string" && v.length > 10_000)
        throw new ValidationError("agent_context must be ≤10000 characters");
      params.push(v);
      sets.push(`agent_context = $${params.length}`);
    }
    if (body.parent_folder_id !== undefined) {
      const newFolderId = validateOptionalUuid(body.parent_folder_id, "parent_folder_id");
      if (newFolderId !== null) {
        const folderCheck = await pool.query<{ project_id: string }>(
          `SELECT project_id FROM project_folders WHERE id = $1 AND deleted_at IS NULL`,
          [newFolderId],
        );
        if (!folderCheck.rows[0] || folderCheck.rows[0].project_id !== ctx.projectId) {
          throw new NotFoundError("parent_folder", newFolderId);
        }
      }
      params.push(newFolderId);
      sets.push(`parent_folder_id = $${params.length}`);
    }
    if (body.labels !== undefined) {
      if (!Array.isArray(body.labels) || body.labels.some((l) => typeof l !== "string")) {
        throw new ValidationError("labels must be an array of strings");
      }
      params.push(JSON.stringify(body.labels));
      sets.push(`labels = $${params.length}::jsonb`);
    }
    if (sets.length === 0) throw new ValidationError("at least one field required");

    await using filesWrite = await openFilesWrite(ctx.projectId);

    const drive = filesWrite.drive;
    // A rename or move onto a name its folder already holds is the person's to fix, not a 500.
    const nameTarget = {
      projectId: ctx.projectId,
      kind: "file" as const,
      name: body.name !== undefined ? validateName(body.name) : previous.name,
      parentFolderId:
        body.parent_folder_id !== undefined
          ? validateOptionalUuid(body.parent_folder_id, "parent_folder_id")
          : previous.parent_folder_id,
      itemId: fileId,
    };
    let driveRename: { from: string; to: string } | null = null;
    if (body.name !== undefined || body.parent_folder_id !== undefined) {
      // Before the Drive: a taken name is refused before anything is renamed there.
      await requireProjectItemNameFree(pool, nameTarget);
      const nextName = body.name !== undefined ? validateName(body.name) : previous.name;
      const nextParent =
        body.parent_folder_id !== undefined
          ? validateOptionalUuid(body.parent_folder_id, "parent_folder_id")
          : previous.parent_folder_id;
      const from = await resolveFilesRowDrivePath(pool, ctx.projectId, previous);
      // A root file's `metadata.source_path` stamp outranks its name in the
      // resolver, so resolving the renamed row with the old stamp kept the old
      // path and the rename never reached the Drive. A rename stays in the
      // file's directory; a move resolves from the new folder alone.
      const fromDir = posix.dirname(from);
      const to =
        nextParent === previous.parent_folder_id
          ? fromDir === "."
            ? nextName
            : `${fromDir}/${nextName}`
          : await resolveFilesRowDrivePath(pool, ctx.projectId, {
              id: previous.id,
              name: nextName,
              parent_folder_id: nextParent,
              metadata: null,
            });
      if (from !== to) {
        if (drive) driveRename = { from, to };
        // Move the stamp with the file, as the agent organize path does, so every reader resolves the new path.
        params.push(to);
        sets.push(
          `metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('source_path', $${params.length}::text)`,
        );
      }
    }
    params.push(fileId, ctx.projectId);
    const update = (queryable: Queryable) =>
      writeProjectItemName(pool, nameTarget, async () => {
        const res = await queryable.query<FileRow>(
          `UPDATE project_files SET ${sets.join(", ")}
           WHERE id = $${params.length - 1} AND project_id = $${params.length} AND deleted_at IS NULL
           RETURNING *`,
          params,
        );
        if (!res.rows[0]) throw new NotFoundError("file", fileId);
      });
    if (drive && driveRename) {
      await renameFilesRowThen(pool, drive, ctx.projectId, driveRename, update, () =>
        listDriveExpectedPaths(pool, ctx.projectId, fileId),
      );
    } else await update(pool);
    const updated = await loadFile(fileId, ctx.userId);
    if (!updated) throw new NotFoundError("file", fileId);
    const renamed = previous.name !== updated.name;
    const moved = previous.parent_folder_id !== updated.parent_folder_id;
    // Moving a file INTO a folder makes it no longer a root-canvas tile.
    // Drop any lingering `project_canvas_items` pin so the persisted
    // layout matches what the UI renders (composePlacements already
    // filters folder-contained files). Without this the agent system
    // prompt keeps advertising the file as "Pinned by user" after the
    // user dragged it off the canvas (Codex /review round-4 —
    // 2026-04-22).
    if (moved && updated.parent_folder_id !== null) {
      await pool.query(
        `DELETE FROM project_canvas_items
         WHERE project_id = $1 AND item_kind = 'file' AND item_id = $2`,
        [ctx.projectId, fileId],
      );
    }
    if (moved) {
      // F09: re-evaluate folder heuristic on every move, including moves
      // back to root. `persistHeuristicForFile` handles the root case
      // (parentFolderId === null) by deleting any prior heuristic row,
      // so a Logo/ → root move correctly downgrades the file. User
      // overrides (classified_by='user') are preserved by the upsert
      // WHERE clause inside.
      await persistHeuristicForFile(pool, fileId, updated.parent_folder_id);
    }
    await recordProjectActivity(pool, {
      projectId: ctx.projectId,
      actorUserId: ctx.userId,
      entityKind: "file",
      entityId: fileId,
      action: moved ? "moved" : renamed ? "renamed" : "updated",
      summary: moved
        ? `Moved file ${updated.name}`
        : renamed
          ? `Renamed file to ${updated.name}`
          : `Updated file ${updated.name}`,
      metadata: {
        from_parent_folder_id: previous.parent_folder_id,
        to_parent_folder_id: updated.parent_folder_id,
      },
    });
    invalidateProjectContext(ctx.projectId);
    return jsonResponse({ file: updated });
  }

  async function deleteFile(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    refuseExternalTalentDelete(ctx);
    const fileId = fileIdFromUrl(req);
    await using filesWrite = await openFilesWrite(ctx.projectId);
    const drive = filesWrite.drive;
    const onDrive = await isProjectFilesWriteOnDrive(ctx.projectId);
    const client = await pool.connect();
    let deleted: LockedFileDeletion | null = null;
    let deletedAtReceipt: string | null = null;
    let commitAttempted = false;
    let workspaceMutationStarted = false;
    let clientReleased = false;
    const releaseClient = () => {
      if (clientReleased) return;
      clientReleased = true;
      client.release();
    };
    try {
      await client.query("BEGIN");
      // Migration 196 fences writes to a shared-mode project's files at the
      // database, admitting them only under this transaction-local marker. A
      // user's delete is one of the writes that may pass: it changes no path, so
      // it cannot diverge the row from the workspace, and it stamps itself as
      // the user's so a later scan will not revive it. Taking the marker here,
      // rather than in the route fence, is deliberate — the marker is scoped to
      // a transaction, and this is the transaction that performs the delete.
      await admitWorkspaceModelLifecycleWrite(client, ctx.projectId);
      const locked = await client.query<LockedFileDeletion>(
        `SELECT pf.id, pf.project_id, pf.parent_folder_id, pf.name, pf.deleted_at::text, pf.metadata, pf.purpose,
                pf.upload_status,
                pfv.storage_path AS current_storage_path,
                pfv.size_bytes AS current_size_bytes,
                pfv.checksum_sha256 AS current_checksum_sha256,
                pf.mime_type
           FROM project_files pf
           LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
          WHERE pf.id = $1 AND pf.project_id = $2
          FOR UPDATE OF pf`,
        [fileId, ctx.projectId],
      );
      deleted = locked.rows[0] ?? null;
      if (deleted) {
        if (drive && !deleted.deleted_at) {
          const path = await resolveFilesRowDrivePath(client, ctx.projectId, deleted);
          await drive.apply([{ kind: "delete", paths: [path] }]);
        }
        if (!deleted.deleted_at && deleted.upload_status === "pending") await queueUploadCleanupForFile(client, fileId);
        const updated = await client.query<{ id: string; deleted_at: string }>(
          `UPDATE project_files
              SET deleted_at = COALESCE(deleted_at, NOW()),
                  metadata = metadata || jsonb_build_object($3::text, $4::text)
           WHERE id = $1 AND project_id = $2
           RETURNING id, deleted_at::text`,
          [fileId, ctx.projectId, WORKSPACE_DELETE_AUTHORITY_METADATA_KEY, WORKSPACE_DELETE_AUTHORITY.user],
        );
        if (!updated.rows[0]) throw new NotFoundError("file", fileId);
        deletedAtReceipt = updated.rows[0].deleted_at;
        // A Drive project's tree is its Drive (deleted above); its host folder is a stale leftover.
        // A row deleted earlier keeps the workspace as it is: its old path may hold a newer file by now.
        if (!onDrive && !deleted.deleted_at)
          await enforceWorkspaceLifecycleState(
            client,
            deleted,
            true,
            artifactsRoot,
            storage,
            closeWorkspaceRoot,
            unlinkWorkspaceEntry,
            () => {
              workspaceMutationStarted = true;
            },
          );
        if (!deleted.deleted_at) {
          await recordProjectActivity(client as unknown as PgPool, {
            projectId: ctx.projectId,
            actorUserId: ctx.userId,
            entityKind: "file",
            entityId: fileId,
            action: "deleted",
            summary: `Deleted file ${deleted.name}`,
          });
        }
      }
      commitAttempted = true;
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (commitAttempted || workspaceMutationStarted) releaseClient();
      if (
        (!commitAttempted && !workspaceMutationStarted) ||
        !(await reconcileWorkspaceLifecycleCommit(
          pool,
          fileId,
          ctx.projectId,
          "delete",
          deleted,
          onDrive,
          artifactsRoot,
          storage,
          closeWorkspaceRoot,
          unlinkWorkspaceEntry,
          error,
        ))
      ) {
        throw error;
      }
    } finally {
      releaseClient();
    }
    if (!deleted) {
      invalidateProjectContext(ctx.projectId);
      return new Response(null, { status: 204 });
    }
    invalidateProjectContext(ctx.projectId);
    if (new URL(req.url).searchParams.get("recoverable_receipt") === "1") {
      return jsonResponse({ deleted_at: deletedAtReceipt ?? deleted.deleted_at });
    }
    return new Response(null, { status: 204 });
  }

  async function restoreFile(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const fileId = fileIdFromUrl(req);
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const rawExpectedDeletedAt = body.expected_deleted_at;
    if (
      typeof rawExpectedDeletedAt !== "string" ||
      rawExpectedDeletedAt.length === 0 ||
      rawExpectedDeletedAt.length > 80
    ) {
      throw new ValidationError("expected_deleted_at must be a non-empty timestamp");
    }
    await using filesWrite = await openFilesWrite(ctx.projectId);
    const drive = filesWrite.drive;
    const onDrive = await isProjectFilesWriteOnDrive(ctx.projectId);
    // On a Drive project the stored bytes stream into a hidden temp file on the
    // Drive BEFORE the transaction: a stream can take minutes, and holding the
    // row lock and an API-pool connection for it starves every other request.
    // The temp is renamed into place only after the restore commits.
    const staged = drive ? await stageRestoreOnDrive(pool, drive, ctx.projectId, fileId) : null;
    let restoreCommitted = false;
    // Codex /review round-12 (2026-04-22): restoring a child from a
    // deleted subtree creates a live-but-unreachable row — the folder
    // cascade in round-6 soft-deleted the whole subtree, and clearing
    // just the file's `deleted_at` without verifying the parent folder
    // is still alive would produce a file that list endpoints filter
    // out (they join on `parent_folder.deleted_at IS NULL`).
    // Look up the file first; if its parent_folder_id points at a
    // deleted folder, reject with 409. The caller should restore the
    // folder first.
    const client = await pool.connect();
    let target: LockedFileDeletion | null = null;
    let commitAttempted = false;
    let workspaceMutationStarted = false;
    let clientReleased = false;
    const releaseClient = () => {
      if (clientReleased) return;
      clientReleased = true;
      client.release();
    };
    try {
      await client.query("BEGIN");
      // Undoing a delete writes to project_files exactly as the delete did, so
      // it needs the same admission marker in its own transaction — without it
      // migration 196 refuses the undo of a deletion it just allowed.
      await admitWorkspaceModelLifecycleWrite(client, ctx.projectId);
      const locked = await client.query<LockedFileDeletion>(
        `SELECT pf.id, pf.project_id, pf.parent_folder_id, pf.name, pf.deleted_at::text,
                pf.purge_started_at::text, pf.metadata, pf.purpose,
                pfv.storage_path AS current_storage_path,
                pfv.size_bytes AS current_size_bytes,
                pfv.checksum_sha256 AS current_checksum_sha256,
                pf.mime_type
           FROM project_files pf
           LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
          WHERE pf.id = $1 AND pf.project_id = $2
          FOR UPDATE OF pf`,
        [fileId, ctx.projectId],
      );
      target = locked.rows[0] ?? null;
      if (!target?.deleted_at) throw new NotFoundError("file", fileId);
      if (target.purge_started_at) throw new FileRestoreConflictError("expired_tombstone");
      if (target.parent_folder_id) {
        const parent = await client.query<{ deleted_at: string | null }>(
          `SELECT deleted_at FROM project_folders WHERE id = $1 AND project_id = $2`,
          [target.parent_folder_id, ctx.projectId],
        );
        if (!parent.rows[0] || parent.rows[0].deleted_at) {
          throw new FileRestoreConflictError("parent_folder_deleted");
        }
      }
      const nameCollision = await client.query<{ id: string }>(
        `SELECT id::text FROM project_files
          WHERE project_id = $1 AND deleted_at IS NULL AND id <> $2
            AND parent_folder_id IS NOT DISTINCT FROM $3
            AND lower(name) = lower($4)
          LIMIT 1`,
        [ctx.projectId, fileId, target.parent_folder_id, target.name],
      );
      if (nameCollision.rows[0]) throw new FileRestoreConflictError("active_name_collision");
      if (staged && staged.path !== (await resolveFilesRowDrivePath(client, ctx.projectId, target))) {
        // The row moved while its bytes streamed; the caller restores again.
        throw new FileRestoreConflictError("stale_tombstone");
      }

      const res = await client.query<FileRow>(
        `UPDATE project_files
            SET deleted_at = NULL,
                metadata = metadata - $3
         WHERE id = $1 AND project_id = $2 AND deleted_at::text = $4
         RETURNING *`,
        [fileId, ctx.projectId, WORKSPACE_DELETE_AUTHORITY_METADATA_KEY, rawExpectedDeletedAt],
      );
      if (!res.rows[0]) throw new NotFoundError("file", fileId);
      // A Drive project's bytes come back through the staged Drive file; its host folder is a stale leftover.
      if (!onDrive)
        await enforceWorkspaceLifecycleState(
          client,
          target,
          false,
          artifactsRoot,
          storage,
          closeWorkspaceRoot,
          unlinkWorkspaceEntry,
          () => {
            workspaceMutationStarted = true;
          },
        );
      commitAttempted = true;
      await client.query("COMMIT");
      restoreCommitted = true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      const reportedError = isActiveNameUniqueViolation(error)
        ? new FileRestoreConflictError("active_name_collision")
        : error;
      if (commitAttempted || workspaceMutationStarted) releaseClient();
      if (
        (!commitAttempted && !workspaceMutationStarted) ||
        !(await reconcileWorkspaceLifecycleCommit(
          pool,
          fileId,
          ctx.projectId,
          "restore",
          target,
          onDrive,
          artifactsRoot,
          storage,
          closeWorkspaceRoot,
          unlinkWorkspaceEntry,
          reportedError,
        ))
      ) {
        throw reportedError;
      }
      restoreCommitted = true;
    } finally {
      releaseClient();
      if (!restoreCommitted) await staged?.discard();
    }
    if (staged && (await staged.place()) !== "renamed") {
      // A file reached that Drive path while the restore committed. The Drive
      // is the truth: its file stays, and `placeStaged` marked the path so the
      // mirror refresh on dispose shows it in Files.
      log.warn("restored bytes not placed over a newer Drive file", { project_id: ctx.projectId, file_id: fileId });
    }
    const restored = await loadFile(fileId, ctx.userId);
    if (!restored) throw new NotFoundError("file", fileId);
    invalidateProjectContext(ctx.projectId);
    return jsonResponse({ file: restored });
  }

  return { updateFile, deleteFile, restoreFile };
}

/** A deleted row's stored bytes in a hidden temp file on the Drive, placed only after the restore commits. */
interface StagedDriveRestore {
  path: string;
  place(): Promise<"renamed" | "exists" | "absent">;
  discard(): Promise<void>;
}

async function stageRestoreOnDrive(
  pool: PgPool,
  drive: FilesDriveWrite,
  projectId: string,
  fileId: string,
): Promise<StagedDriveRestore | null> {
  const result = await pool.query<LockedFileDeletion>(
    `SELECT pf.id, pf.name, pf.parent_folder_id, pf.metadata,
            pfv.storage_path AS current_storage_path, pfv.size_bytes AS current_size_bytes
       FROM project_files pf
       LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
      WHERE pf.id = $1 AND pf.project_id = $2 AND pf.deleted_at IS NOT NULL`,
    [fileId, projectId],
  );
  const row = result.rows[0];
  const sizeBytes = row ? parseStoredFileSize(row.current_size_bytes) : null;
  // The transaction reports a missing or unrestorable row with its own error.
  if (!row?.current_storage_path || sizeBytes === null) return null;
  const path = await resolveFilesRowDrivePath(pool, projectId, row);
  const temp = await drive.stageStored({ path, fileId, storageKey: row.current_storage_path, sizeBytes });
  return {
    path,
    place: () => drive.placeStaged(temp, path),
    discard: () =>
      drive.lease.remove(temp).then(
        () => undefined,
        () => undefined,
      ),
  };
}

function isActiveNameUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; constraint?: unknown };
  return candidate.code === "23505" && candidate.constraint === "idx_project_files_unique_name";
}

type WorkspaceLifecycleOperation = "delete" | "restore";

async function reconcileWorkspaceLifecycleCommit(
  pool: PgPool,
  fileId: string,
  projectId: string,
  operation: WorkspaceLifecycleOperation,
  fallbackTarget: LockedFileDeletion | null,
  onDrive: boolean,
  artifactsRoot: string | undefined,
  storage: StorageDriver,
  closeWorkspaceRoot: CloseWorkspaceRoot,
  unlinkWorkspaceEntry: UnlinkWorkspaceEntry,
  commitError: unknown,
): Promise<boolean> {
  try {
    const result = await pool.query<LockedFileDeletion>(
      `SELECT pf.id, pf.project_id, pf.parent_folder_id, pf.name, pf.deleted_at::text, pf.metadata, pf.purpose,
              pfv.storage_path AS current_storage_path,
              pfv.size_bytes AS current_size_bytes,
              pfv.checksum_sha256 AS current_checksum_sha256,
              pf.mime_type
         FROM project_files pf
         LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
        WHERE pf.id = $1 AND pf.project_id = $2`,
      [fileId, projectId],
    );
    const authoritative = result.rows[0] ?? null;
    const authoritativeDeleted = !authoritative || Boolean(authoritative.deleted_at);
    const target = authoritative ?? fallbackTarget;
    if (target && !onDrive) {
      await enforceWorkspaceLifecycleState(
        pool,
        target,
        authoritativeDeleted,
        artifactsRoot,
        storage,
        closeWorkspaceRoot,
        unlinkWorkspaceEntry,
        undefined,
        true,
      );
    }
    return authoritativeDeleted === (operation === "delete");
  } catch (reconciliationError) {
    log.error("workspace lifecycle commit reconciliation failed", {
      file_id: fileId,
      project_id: projectId,
      operation,
      commit_error: errorMessage(commitError),
      reconciliation_error: errorMessage(reconciliationError),
    });
    const partialStateError = new WorkerError(
      `Workspace ${operation} commit outcome could not be reconciled`,
      WORKSPACE_LIFECYCLE_PARTIAL_STATE_ERROR_CODE,
      500,
    );
    Object.defineProperty(partialStateError, "cause", { value: reconciliationError });
    throw partialStateError;
  }
}

/**
 * The canonical-workspace path of a chat attachment, or null when this row is
 * not one.
 *
 * Attachments are the one Files row that reaches a shared-mode project's tree
 * without a sync origin, so they need their own path resolution. The name is
 * read from the row's own `metadata.source_path`, written by the projection
 * next to the bytes it wrote, and re-normalized against the project root here:
 * the value is durable state rather than request input, but it still crosses
 * into a filesystem unlink, so it is validated once at this boundary. Anything
 * that is not a plain in-root leaf resolves to null and no unlink is attempted.
 */
function canonicalChatAttachmentWorkspacePath(target: LockedFileDeletion): string | null {
  if (target.purpose !== CHAT_ATTACHMENT_UPLOAD_PURPOSE) return null;
  const metadata = typeof target.metadata === "string" ? safeParseMetadata(target.metadata) : (target.metadata ?? null);
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const sourcePath = (metadata as Record<string, unknown>).source_path;
  if (typeof sourcePath !== "string" || sourcePath !== sourcePath.trim() || sourcePath.includes("\\")) return null;
  // The projection writes attachments as leaves of the project root, so a
  // separator here means the row is not shaped like one and is left alone.
  if (sourcePath.includes("/")) return null;
  return normalizeWorkspaceEventPath("/workspace", sourcePath) === sourcePath ? sourcePath : null;
}

function safeParseMetadata(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function enforceWorkspaceLifecycleState(
  queryable: Queryable,
  target: LockedFileDeletion,
  deleted: boolean,
  artifactsRoot: string | undefined,
  storage: StorageDriver,
  closeWorkspaceRoot: CloseWorkspaceRoot,
  unlinkWorkspaceEntry: UnlinkWorkspaceEntry,
  onMutationStart: () => void = () => undefined,
  preserveExistingActive = false,
): Promise<void> {
  const attachmentPath = canonicalChatAttachmentWorkspacePath(target);
  if (attachmentPath !== null) {
    // A chat attachment never carries a sync origin: the projection stamps it
    // `source_kind: "chat_attachment"` with no task_id, which is deliberately
    // not a WORKSPACE_SYNC_SOURCE_KIND, so `readWorkspaceSyncOrigin` returns
    // null and the origin path below cannot mirror it. It still lives in the
    // canonical project tree, written there by
    // workspace-chat-attachment-projection.ts, so both halves of the lifecycle
    // have to reach that root directly or the bytes and the row diverge: a
    // delete that leaves the bytes lets the agent read a file the Files page
    // says is gone, and a restore that leaves them absent shows the file back
    // while the next agent turn still cannot open it.
    const projectRoot = resolveProjectWorkspacePath(target.project_id, artifactsRoot);
    if (deleted) {
      await unlinkProjectWorkspaceFile(
        projectRoot,
        attachmentPath,
        closeWorkspaceRoot,
        unlinkWorkspaceEntry,
        onMutationStart,
      );
      return;
    }
    await restoreProjectWorkspaceFile(
      projectRoot,
      attachmentPath,
      storage,
      target.id,
      target.current_storage_path,
      target.current_size_bytes,
      target.current_checksum_sha256,
      target.mime_type,
      closeWorkspaceRoot,
      onMutationStart,
      preserveExistingActive,
    );
    return;
  }
  const origin = readWorkspaceSyncOrigin(target.metadata);
  if (!origin) return;
  if (!(await sourceTaskBelongsToProject(queryable, origin.taskId, target.project_id))) {
    throw new Error(`Workspace source task ${origin.taskId} no longer belongs to project`);
  }
  const workspaceRoot = await resolveWorkspaceRootForOrigin(queryable, origin, target.project_id, artifactsRoot);
  if (deleted) {
    await unlinkProjectWorkspaceFile(
      workspaceRoot,
      origin.sourcePath,
      closeWorkspaceRoot,
      unlinkWorkspaceEntry,
      onMutationStart,
    );
    return;
  }
  await restoreProjectWorkspaceFile(
    workspaceRoot,
    origin.sourcePath,
    storage,
    target.id,
    target.current_storage_path,
    target.current_size_bytes,
    target.current_checksum_sha256,
    target.mime_type,
    closeWorkspaceRoot,
    onMutationStart,
    preserveExistingActive,
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseStoredFileSize(raw: number | string | null): number | null {
  const size = typeof raw === "string" && /^[0-9]+$/.test(raw) ? Number(raw) : raw;
  return typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? size : null;
}

async function restoreProjectWorkspaceFile(
  workspaceRoot: string,
  relativePath: string,
  storage: StorageDriver,
  targetId: string,
  storagePath: string | null,
  rawExpectedSize: number | string | null,
  expectedChecksum: string | null,
  mimeType: string | null,
  closeWorkspaceRoot: CloseWorkspaceRoot,
  onMutationStart: () => void = () => undefined,
  preserveExisting = false,
): Promise<void> {
  const root = await open(workspaceRoot, DIRECTORY_OPEN_FLAGS);
  try {
    if (preserveExisting) {
      const existingFd = openFileForReadAt(root.fd, relativePath);
      if (existingFd !== null) {
        closeSync(existingFd);
        return;
      }
    }
    const expectedSize = parseStoredFileSize(rawExpectedSize);
    if (!storagePath || expectedSize === null || !expectedChecksum || !/^[a-f0-9]{64}$/i.test(expectedChecksum)) {
      throw new Error(`Workspace restore durable version is unavailable for ${targetId}`);
    }
    const maxBytes = maxWorkspaceSyncFileBytes({ path: relativePath, mimeType: mimeType ?? "" });
    if (expectedSize > maxBytes) {
      throw new Error(`Workspace restore durable version exceeds the sync limit for ${relativePath}`);
    }
    const bytes = await readStorageBytesBounded(storage, storagePath, expectedSize);
    const checksum = createHash("sha256").update(bytes).digest("hex");
    if (checksum !== expectedChecksum.toLowerCase()) {
      throw new Error(`Workspace restore checksum mismatch for ${relativePath}`);
    }
    if (preserveExisting) {
      try {
        writeFileExclusiveAt(root.fd, relativePath, bytes);
      } catch (error) {
        if (isExistingPath(error)) return;
        throw error;
      }
      return;
    }
    try {
      writeFileExclusiveAt(root.fd, relativePath, bytes);
      onMutationStart();
    } catch (error) {
      if (isExistingPath(error)) throw new FileRestoreConflictError("existing_workspace_path");
      throw error;
    }
  } finally {
    await closeWorkspaceRoot(root);
  }
}

async function readStorageBytesBounded(
  storage: StorageDriver,
  storagePath: string,
  expectedSize: number,
): Promise<Uint8Array> {
  const reader = (await storage.getStream(storagePath)).getReader();
  const bytes = new Uint8Array(expectedSize);
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      const nextTotal = total + next.value.byteLength;
      if (nextTotal > expectedSize) throw new Error(`Workspace restore byte length exceeds its durable version`);
      bytes.set(next.value, total);
      total = nextTotal;
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (total !== expectedSize) throw new Error(`Workspace restore byte length does not match its durable version`);
  return bytes;
}

async function resolveWorkspaceRootForOrigin(
  queryable: Queryable,
  origin: WorkspaceSyncOrigin,
  projectId: string,
  artifactsRoot?: string,
): Promise<string> {
  if (origin.sessionId) {
    const result = await queryable.query<{ cwd_path: string }>(
      `SELECT cwd_path
         FROM agent_sessions
        WHERE id = $1 AND task_id = $2`,
      [origin.sessionId, origin.taskId],
    );
    const cwdPath = result.rows[0]?.cwd_path;
    if (!cwdPath) throw new Error(`Workspace source session ${origin.sessionId} is unavailable`);
    resolveClaimedWorkspaceMode(origin.taskId, projectId, cwdPath);
    return cwdPath;
  }
  const cwdPath = await resolveWorkspacePathForTask(queryable, origin.taskId, artifactsRoot);
  resolveClaimedWorkspaceMode(origin.taskId, projectId, cwdPath);
  return cwdPath;
}

async function unlinkProjectWorkspaceFile(
  workspaceRoot: string,
  relativePath: string,
  closeWorkspaceRoot: CloseWorkspaceRoot,
  unlinkWorkspaceEntry: UnlinkWorkspaceEntry,
  onMutationStart: () => void = () => undefined,
): Promise<void> {
  let root: Awaited<ReturnType<typeof open>>;
  try {
    root = await open(workspaceRoot, DIRECTORY_OPEN_FLAGS);
  } catch (error) {
    if (isMissingPath(error)) return;
    throw error;
  }
  try {
    onMutationStart();
    unlinkWorkspaceEntry(root.fd, relativePath);
  } finally {
    await closeWorkspaceRoot(root);
  }
}

async function sourceTaskBelongsToProject(queryable: Queryable, taskId: string, projectId: string): Promise<boolean> {
  const result = await queryable.query<{ id: string }>(`SELECT id FROM tasks WHERE id = $1 AND project_id = $2`, [
    taskId,
    projectId,
  ]);
  return Boolean(result.rows[0]);
}

function isMissingPath(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

function isExistingPath(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "EEXIST");
}
