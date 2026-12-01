import { createHash } from "node:crypto";
import { closeSync, fstatSync, readSync, writeSync } from "node:fs";
import type { PoolClient } from "pg";
import {
  type DirectoryBoundRegularFileStat,
  listDirectoryNamesAt,
  openFileForExclusiveWriteAt,
  openFileForReadAt,
  removeFileInDirectoryIfBoundToHash,
  renameFileExclusiveInDirectoryIfBound,
} from "@/agent/directory-fd.ts";
import { recordBootstrapSkippedRows } from "@/project-files/drive-mirror-files-store.ts";
import { StoredFileStreamError } from "@/project-files/drive-stored-file-fetch.ts";
import {
  type FilesDriveWrite,
  isProjectFilesWriteOnDrive,
  openFilesWrite,
} from "@/project-files/drive-write-through.ts";

export {
  CHAT_ATTACHMENT_CHECKSUM_METADATA_KEY,
  CHAT_ATTACHMENT_READY_METADATA_KEY,
  CHAT_ATTACHMENT_UPLOAD_PURPOSE,
} from "@/agent/chat-attachment-contract.ts";

import {
  CHAT_ATTACHMENT_CHECKSUM_METADATA_KEY,
  CHAT_ATTACHMENT_MESSAGE_ID_METADATA_KEY,
  CHAT_ATTACHMENT_READY_METADATA_KEY,
  CHAT_ATTACHMENT_SESSION_ID_METADATA_KEY,
  CHAT_ATTACHMENT_UPLOAD_PURPOSE,
} from "@/agent/chat-attachment-contract.ts";
import { openCanonicalProjectWorkspaceFd, resolveProjectWorkspacePath } from "@/agent/workspace.ts";
import { NO_WORKSPACE_IGNORE_RULES } from "@/agent/workspace-ignore-rules.ts";
import { authorizeWorkspaceSyncProjection } from "@/agent/workspace-sync-admission.ts";
import type { PgPool } from "@/db/pool.ts";
import { FIGMA_PARSE_STATUS, FIGMA_PARSE_STATUS_KEY } from "@/figma/fig-parse-types.ts";
import type { ProjectDriveLease } from "@/sandbox/project-drive-access.ts";
import { NotFoundError, WorkerError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { assertProjectWorkspaceRolloutAdmissionAllowed } from "@/workspace-rollout/workspace-project-rollout-state.ts";
import { chooseAvailableFileName, FIGMA_MIME, normalizeMimeType } from "../routes/files-helpers.ts";

const log = createLogger("workspace-chat-attachment-projection");

const CHAT_ATTACHMENT_CANDIDATE_METADATA_KEY = "chat_attachment_candidate_path";
export const PROJECT_WORKSPACE_ATTACHMENT_PARTIAL_COMMIT = "PROJECT_WORKSPACE_ATTACHMENT_PARTIAL_COMMIT";

interface ProjectWorkspaceChatAttachmentBinding {
  sessionId: string;
  messageId: string;
}

interface ProjectWorkspaceChatAttachmentReservationInput {
  artifactsRoot?: string;
  projectId: string;
  fileId: string;
  actorUserId?: string;
  binding: ProjectWorkspaceChatAttachmentBinding;
}

interface ProjectWorkspaceChatAttachmentInput extends ProjectWorkspaceChatAttachmentReservationInput {
  storage: StorageDriver;
}

interface PendingAttachmentRow {
  name: string;
  mime_type: string | null;
  size_bytes: number | string;
  storage_path: string | null;
  uploaded_by: string | null;
  metadata: unknown;
}

interface ProjectWorkspaceChatAttachmentResult {
  fileId: string;
  versionId: string;
  name: string;
  path: string;
}

function metadataRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

async function hashOpenFile(fd: number): Promise<{ checksum: string; size: number }> {
  const hash = createHash("sha256");
  let size = 0;
  while (true) {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    const bytesRead = readSync(fd, chunk, 0, chunk.byteLength, size);
    if (bytesRead === 0) break;
    hash.update(chunk.subarray(0, bytesRead));
    size += bytesRead;
  }
  return { checksum: hash.digest("hex"), size };
}

async function streamStorageToFd(
  storage: StorageDriver,
  storagePath: string,
  fd: number,
  expectedSize: number,
): Promise<{ checksum: string; size: number; identity: DirectoryBoundRegularFileStat }> {
  const hash = createHash("sha256");
  const reader = (await storage.getStream(storagePath)).getReader();
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > expectedSize) {
        await reader.cancel().catch(() => undefined);
        throw new Error("chat attachment storage stream exceeded its verified size");
      }
      hash.update(value);
      let offset = 0;
      while (offset < value.byteLength) {
        const written = writeSync(fd, value, offset, value.byteLength - offset);
        if (written === 0) throw new Error("workspace attachment write made no progress");
        offset += written;
      }
      size += value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
  const stat = fstatSync(fd);
  return {
    checksum: hash.digest("hex"),
    size,
    identity: { size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode & 0o777, dev: stat.dev, ino: stat.ino },
  };
}

async function removeCurrentStagingFile(rootFd: number, stagingName: string): Promise<void> {
  const fd = openFileForReadAt(rootFd, stagingName);
  if (fd === null) return;
  let identity: DirectoryBoundRegularFileStat;
  let checksum: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("staged chat attachment is not a trusted regular file");
    identity = { size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode & 0o777, dev: stat.dev, ino: stat.ino };
    checksum = (await hashOpenFile(fd)).checksum;
  } finally {
    closeSync(fd);
  }
  if (!removeFileInDirectoryIfBoundToHash(rootFd, stagingName, identity, checksum)) {
    throw new Error("staged chat attachment changed during cleanup");
  }
}

type Queryable = Pick<PoolClient, "query">;

/** The names of the project's other root Files rows. */
async function loadRootFileNames(client: Queryable, input: { projectId: string; fileId: string }): Promise<string[]> {
  const durable = await client.query<{ name: string }>(
    `SELECT name FROM project_files
      WHERE project_id = $1 AND id <> $2 AND parent_folder_id IS NULL AND deleted_at IS NULL`,
    [input.projectId, input.fileId],
  );
  return durable.rows.map((item) => item.name);
}

export async function reserveWorkspaceChatAttachmentCandidate(
  pool: PgPool,
  input: ProjectWorkspaceChatAttachmentReservationInput,
): Promise<string> {
  // On the Drive the host folder is a stale cache; the projection itself never replaces a Drive file.
  const onDrive = await isProjectFilesWriteOnDrive(input.projectId);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const project = await client.query<{ workspace_model_enabled: boolean }>(
      `SELECT workspace_model_enabled FROM projects WHERE id = $1 FOR UPDATE`,
      [input.projectId],
    );
    if (!project.rows[0]) throw new NotFoundError("project", input.projectId);
    if (!project.rows[0].workspace_model_enabled) throw new Error("attachment reservation requires shared mode");
    await assertProjectWorkspaceRolloutAdmissionAllowed(client, input.projectId);
    await authorizeWorkspaceSyncProjection(client);
    const pending = await client.query<PendingAttachmentRow>(
      `SELECT name, mime_type, size_bytes, storage_path, uploaded_by, metadata
         FROM project_files
        WHERE id = $1 AND project_id = $2 AND upload_status = 'pending'
          AND purpose = $3 AND deleted_at IS NULL
        FOR UPDATE`,
      [input.fileId, input.projectId, CHAT_ATTACHMENT_UPLOAD_PURPOSE],
    );
    const row = pending.rows[0];
    if (!row) throw new NotFoundError("file", input.fileId);
    if (input.actorUserId && row.uploaded_by !== input.actorUserId) throw new NotFoundError("file", input.fileId);
    const metadata = metadataRecord(row.metadata);
    if (metadata[CHAT_ATTACHMENT_READY_METADATA_KEY] !== true) throw new Error("chat attachment upload is not ready");
    const existingCandidate = metadata[CHAT_ATTACHMENT_CANDIDATE_METADATA_KEY];
    if (typeof existingCandidate === "string" && existingCandidate.length > 0) {
      if (
        metadata.chat_attachment_session_id !== input.binding.sessionId ||
        metadata.chat_attachment_message_id !== input.binding.messageId
      ) {
        throw new Error("chat attachment is reserved for another turn");
      }
      await client.query("COMMIT");
      return existingCandidate;
    }
    const durable = await loadRootFileNames(client, input);
    let candidate: string;
    if (onDrive) {
      candidate = chooseAvailableFileName(row.name, durable);
    } else {
      const root = openCanonicalProjectWorkspaceFd(resolveProjectWorkspacePath(input.projectId, input.artifactsRoot));
      try {
        candidate = chooseAvailableFileName(row.name, [...durable, ...listDirectoryNamesAt(root)]);
      } finally {
        closeSync(root);
      }
    }
    await client.query(
      `UPDATE project_files
          SET name = $2,
              metadata = COALESCE(metadata, '{}'::jsonb) || $3::jsonb
        WHERE id = $1`,
      [
        input.fileId,
        candidate,
        JSON.stringify({
          [CHAT_ATTACHMENT_CANDIDATE_METADATA_KEY]: candidate,
          [CHAT_ATTACHMENT_SESSION_ID_METADATA_KEY]: input.binding.sessionId,
          [CHAT_ATTACHMENT_MESSAGE_ID_METADATA_KEY]: input.binding.messageId,
        }),
      ],
    );
    await client.query("COMMIT");
    return candidate;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Undo a reservation made before its user message became durable. The exact
 * binding and optional uploader check prevent one failed turn from releasing a
 * candidate now owned by another turn or actor.
 */
export async function releaseWorkspaceChatAttachmentCandidate(
  pool: PgPool,
  input: ProjectWorkspaceChatAttachmentReservationInput,
): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // A reservation only ever exists on a migrated project, and every
    // `project_files` write there is fenced unless this transaction-local
    // marker is set (migration 196). Without it the undo below always raised
    // PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED, so the reservation the
    // reserve path took under the same marker could never be given back.
    // Blocked rollout states stay fail-closed: the fence rejects them
    // regardless of the marker.
    await authorizeWorkspaceSyncProjection(client);
    const pending = await client.query<PendingAttachmentRow>(
      `SELECT metadata, uploaded_by
         FROM project_files
        WHERE id = $1 AND project_id = $2 AND upload_status = 'pending'
          AND purpose = $3 AND deleted_at IS NULL
        FOR UPDATE`,
      [input.fileId, input.projectId, CHAT_ATTACHMENT_UPLOAD_PURPOSE],
    );
    const row = pending.rows[0];
    if (!row || (input.actorUserId && row.uploaded_by !== input.actorUserId)) {
      await client.query("COMMIT");
      return false;
    }
    const metadata = metadataRecord(row.metadata);
    const ownsReservation =
      typeof metadata[CHAT_ATTACHMENT_CANDIDATE_METADATA_KEY] === "string" &&
      metadata.chat_attachment_session_id === input.binding.sessionId &&
      metadata.chat_attachment_message_id === input.binding.messageId;
    if (!ownsReservation) {
      await client.query("COMMIT");
      return false;
    }
    await client.query(
      `UPDATE project_files
          SET metadata = COALESCE(metadata, '{}'::jsonb) - $2::text[]
        WHERE id = $1`,
      [
        input.fileId,
        [CHAT_ATTACHMENT_CANDIDATE_METADATA_KEY, "chat_attachment_session_id", "chat_attachment_message_id"],
      ],
    );
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

interface StagedAttachment {
  row: PendingAttachmentRow & { storage_path: string };
  checksum: string;
  expectedSize: number;
}

/** Open the projection transaction: the project row lock, shared mode, rollout admission. */
async function beginProjection(client: PoolClient, projectId: string): Promise<void> {
  await client.query("BEGIN");
  const project = await client.query<{ workspace_model_enabled: boolean }>(
    `SELECT workspace_model_enabled FROM projects WHERE id = $1 FOR UPDATE`,
    [projectId],
  );
  if (!project.rows[0]?.workspace_model_enabled) throw new Error("attachment projection requires shared mode");
  await assertProjectWorkspaceRolloutAdmissionAllowed(client, projectId);
  await authorizeWorkspaceSyncProjection(client);
}

/** The staged upload, only once its exact user message is durable and still bound to this turn. */
async function loadStagedAttachment(
  client: Queryable,
  input: ProjectWorkspaceChatAttachmentInput,
): Promise<StagedAttachment> {
  const durableTurn = await client.query<{ id: string }>(
    `SELECT am.id::text
       FROM agent_messages am
       JOIN agent_sessions session ON session.id = am.session_id
       JOIN tasks task ON task.id = session.task_id
      WHERE am.id = $1 AND am.session_id = $2
        AND am.role = 'user' AND am.message_type = 'message'
        AND task.project_id = $3
        AND EXISTS (
          SELECT 1
            FROM jsonb_array_elements(COALESCE(am.content -> 'attachments', '[]'::jsonb)) attachment
           WHERE attachment ->> 'fileId' = $4
              OR attachment -> 'mask' ->> 'fileId' = $4
        )`,
    [input.binding.messageId, input.binding.sessionId, input.projectId, input.fileId],
  );
  if (!durableTurn.rows[0]) throw new Error("chat attachment projection requires a durable user message");
  const pending = await client.query<PendingAttachmentRow>(
    `SELECT name, mime_type, size_bytes, storage_path, uploaded_by, metadata
       FROM project_files
      WHERE id = $1 AND project_id = $2 AND upload_status = 'pending'
        AND purpose = $3 AND deleted_at IS NULL
      FOR UPDATE`,
    [input.fileId, input.projectId, CHAT_ATTACHMENT_UPLOAD_PURPOSE],
  );
  const row = pending.rows[0];
  if (!row?.storage_path) throw new NotFoundError("file", input.fileId);
  const metadata = metadataRecord(row.metadata);
  if (
    metadata.chat_attachment_session_id !== input.binding.sessionId ||
    metadata.chat_attachment_message_id !== input.binding.messageId
  ) {
    throw new Error("chat attachment turn binding changed before projection");
  }
  const checksum = metadata[CHAT_ATTACHMENT_CHECKSUM_METADATA_KEY];
  const expectedSize = Number(row.size_bytes);
  if (typeof checksum !== "string" || !Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
    throw new Error("chat attachment staging metadata is invalid");
  }
  return { row: { ...row, storage_path: row.storage_path }, checksum, expectedSize };
}

/** The first version and the active row under `name`; the caller commits. */
async function activateAttachment(
  client: Queryable,
  fileId: string,
  staged: StagedAttachment,
  name: string,
): Promise<string> {
  const { row, checksum, expectedSize } = staged;
  const version = await client.query<{ id: string }>(
    `INSERT INTO project_file_versions (
       file_id, version_number, storage_path, size_bytes, checksum_sha256, created_by, change_note
     ) VALUES ($1, 1, $2, $3, $4, $5, $6) RETURNING id`,
    [fileId, row.storage_path, expectedSize, checksum, row.uploaded_by, CHAT_ATTACHMENT_UPLOAD_PURPOSE],
  );
  const versionId = version.rows[0]?.id;
  if (!versionId) throw new Error("workspace chat attachment version insert returned no id");
  await client.query(
    `UPDATE project_files SET
       name = $2, parent_folder_id = NULL, storage_path = $3,
       current_version_id = $4, upload_status = 'active',
       metadata = COALESCE(metadata, '{}'::jsonb) || $5::jsonb
     WHERE id = $1`,
    [
      fileId,
      name,
      row.storage_path,
      versionId,
      JSON.stringify({
        source_kind: CHAT_ATTACHMENT_UPLOAD_PURPOSE,
        source_path: name,
        ...(normalizeMimeType(row.mime_type) === FIGMA_MIME
          ? { [FIGMA_PARSE_STATUS_KEY]: FIGMA_PARSE_STATUS.QUEUED }
          : {}),
      }),
    ],
  );
  return versionId;
}

const partialCommitError = () =>
  new WorkerError(
    "The attachment reached the canonical workspace, but its durable projection outcome is unknown",
    PROJECT_WORKSPACE_ATTACHMENT_PARTIAL_COMMIT,
    500,
  );

/**
 * On a project VM the Drive is the one tree: the bytes stream onto it under the
 * first free name (never replacing an agent's Drive-only file) before the
 * transaction opens, so no project lock or pool connection waits on the VM,
 * and no host copy is written. A failed projection removes the placed file.
 *
 * This runs inside the turn job (`resolvePromptAttachments`). When the VM
 * cannot pull the bytes from the broker (`StoredFileStreamError`) the
 * attachment still lands in Files, owed to the Drive like a file the bootstrap
 * deferred: the turn starts, tells the agent the file is still being copied,
 * and the background owed copy at the attach brings it over. Throwing here
 * crashed the whole turn and spent its retries on the same flaky link.
 */
async function projectOntoDrive(
  pool: PgPool,
  input: ProjectWorkspaceChatAttachmentInput,
  drive: FilesDriveWrite,
  candidateName: string,
): Promise<ProjectWorkspaceChatAttachmentResult> {
  const precheck = await pool.connect();
  let staged: StagedAttachment;
  let taken: string[];
  try {
    staged = await loadStagedAttachment(precheck, input);
    taken = await loadRootFileNames(precheck, input);
  } finally {
    precheck.release();
  }
  const placed = await drive
    .writeStoredUnderFreeName(
      { fileId: input.fileId, storageKey: staged.row.storage_path, sizeBytes: staged.expectedSize },
      { folder: null, name: candidateName, taken },
    )
    .catch((error: unknown) => {
      if (!(error instanceof StoredFileStreamError)) throw error;
      log.warn("chat attachment did not stream onto the project drive; it stays owed", {
        project_id: input.projectId,
        file_id: input.fileId,
        exit_code: error.exitCode,
        stderr: error.stderr,
      });
      return null;
    });
  // An owed row claims a name free in Files and, when the VM can tell, on the Drive;
  // a Drive file at that name anyway keeps it owed until the mirror moves it (`isUnplacedFirstSave`).
  const name =
    placed ??
    (await drive.freeName({ folder: null, name: candidateName, taken }).catch((error: unknown) => {
      log.warn("owed chat attachment could not probe the Drive for a free name", {
        project_id: input.projectId,
        file_id: input.fileId,
        error: String(error).slice(0, 300),
      });
      return null;
    })) ??
    chooseAvailableFileName(candidateName, taken);
  const undoPlaced = () =>
    placed ? removePlacedAttachment(drive.lease, name, staged).catch(() => undefined) : undefined;
  const client = await pool.connect().catch(async (error: unknown) => {
    await undoPlaced();
    throw error;
  });
  let commitStarted = false;
  try {
    await beginProjection(client, input.projectId);
    const locked = await loadStagedAttachment(client, input);
    if (locked.row.storage_path !== staged.row.storage_path || locked.checksum !== staged.checksum) {
      throw new Error("chat attachment changed during projection");
    }
    const versionId = await activateAttachment(client, input.fileId, locked, name);
    if (!placed) await recordBootstrapSkippedRows(client, input.projectId, [{ fileId: input.fileId, versionId }]);
    commitStarted = true;
    await client.query("COMMIT");
    return { fileId: input.fileId, versionId, name, path: name };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (commitStarted) throw partialCommitError();
    await undoPlaced();
    throw error;
  } finally {
    client.release();
  }
}

/** Undo a placed attachment only while the Drive still holds exactly its bytes: a chat's edit in the gap stays. */
async function removePlacedAttachment(lease: ProjectDriveLease, name: string, staged: StagedAttachment): Promise<void> {
  const scan = await lease.scan({
    paths: [name],
    ignore: NO_WORKSPACE_IGNORE_RULES,
    maxEntries: 1,
    maxDirectories: 1,
    hashMaxBytes: staged.expectedSize,
  });
  const placed = scan.entries.find((entry) => entry.path === name && entry.kind === "file");
  if (placed?.size === staged.expectedSize && placed.sha256 === staged.checksum) await lease.remove(name);
}

/** Project a staged upload only after its exact user message is durable. */
export async function projectWorkspaceChatAttachment(
  pool: PgPool,
  input: ProjectWorkspaceChatAttachmentInput,
): Promise<ProjectWorkspaceChatAttachmentResult> {
  let candidateName = await reserveWorkspaceChatAttachmentCandidate(pool, input);
  // The Drive lease (and its bootstrap or wake refresh) is taken before any
  // transaction locks the project: those run on other connections and would
  // otherwise wait on this transaction's locks forever. The per-path refresh
  // runs on dispose, after the transaction ended.
  await using filesWrite = await openFilesWrite(input.projectId);
  // `return await`: the lease is disposed only after the Drive projection finished.
  if (filesWrite.drive) return await projectOntoDrive(pool, input, filesWrite.drive, candidateName);
  const stagingName = `.somic-attachment-${input.fileId}.tmp`;
  // Open the workspace descriptor before taking a pool slot: a filesystem failure
  // here would otherwise throw past the `finally` that releases the client.
  const root = openCanonicalProjectWorkspaceFd(resolveProjectWorkspacePath(input.projectId, input.artifactsRoot));
  const client = await pool.connect().catch((error: unknown) => {
    closeSync(root);
    throw error;
  });
  let createdIdentity: DirectoryBoundRegularFileStat | null = null;
  let createdChecksum: string | null = null;
  let commitStarted = false;
  try {
    await beginProjection(client, input.projectId);
    const staged = await loadStagedAttachment(client, input);
    const { row, checksum, expectedSize } = staged;

    let reuseExistingCandidate = false;
    const existingFd = openFileForReadAt(root, candidateName);
    if (existingFd !== null) {
      try {
        const existingStat = fstatSync(existingFd);
        const existing = await hashOpenFile(existingFd);
        reuseExistingCandidate =
          existingStat.isFile() &&
          existingStat.nlink === 1 &&
          existing.size === expectedSize &&
          existing.checksum === checksum;
      } finally {
        closeSync(existingFd);
      }
      if (!reuseExistingCandidate) {
        candidateName = chooseAvailableFileName(row.name, [
          ...(await loadRootFileNames(client, input)),
          ...listDirectoryNamesAt(root),
        ]);
        await client.query(
          `UPDATE project_files
              SET name = $2,
                  metadata = COALESCE(metadata, '{}'::jsonb) || $3::jsonb
            WHERE id = $1`,
          [input.fileId, candidateName, JSON.stringify({ [CHAT_ATTACHMENT_CANDIDATE_METADATA_KEY]: candidateName })],
        );
      }
    }
    if (!reuseExistingCandidate) {
      const stagedFd = openFileForReadAt(root, stagingName);
      if (stagedFd !== null) {
        let stagedMatches = false;
        try {
          const stagedFile = await hashOpenFile(stagedFd);
          stagedMatches = stagedFile.size === expectedSize && stagedFile.checksum === checksum;
          const stat = fstatSync(stagedFd);
          if (!stat.isFile() || stat.nlink !== 1)
            throw new Error("staged chat attachment is not a trusted regular file");
          createdIdentity = {
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            mode: stat.mode & 0o777,
            dev: stat.dev,
            ino: stat.ino,
          };
          createdChecksum = stagedFile.checksum;
        } finally {
          closeSync(stagedFd);
        }
        if (!stagedMatches) {
          await removeCurrentStagingFile(root, stagingName);
          createdIdentity = null;
          createdChecksum = null;
        }
      }
      if (!createdIdentity || !createdChecksum) {
        const fd = openFileForExclusiveWriteAt(root, stagingName);
        try {
          const written = await streamStorageToFd(input.storage, row.storage_path, fd, expectedSize);
          createdIdentity = written.identity;
          createdChecksum = written.checksum;
          if (written.size !== expectedSize || written.checksum !== checksum) {
            throw new Error("chat attachment storage bytes failed verification");
          }
        } finally {
          closeSync(fd);
        }
      }
      renameFileExclusiveInDirectoryIfBound(root, stagingName, candidateName, createdIdentity, createdChecksum);
    }

    const versionId = await activateAttachment(client, input.fileId, staged, candidateName);
    commitStarted = true;
    await client.query("COMMIT");
    return { fileId: input.fileId, versionId, name: candidateName, path: candidateName };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (commitStarted) throw partialCommitError();
    if (createdIdentity && createdChecksum) {
      const visibleRemoved = removeFileInDirectoryIfBoundToHash(root, candidateName, createdIdentity, createdChecksum);
      if (!visibleRemoved) {
        removeFileInDirectoryIfBoundToHash(root, stagingName, createdIdentity, createdChecksum);
      }
    } else {
      await removeCurrentStagingFile(root, stagingName);
    }
    throw error;
  } finally {
    closeSync(root);
    client.release();
  }
}
