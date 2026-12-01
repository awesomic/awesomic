import { createHash } from "node:crypto";
import { closeSync } from "node:fs";
import type { PoolClient } from "pg";
import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { CHAT_ATTACHMENT_UPLOAD_PURPOSE } from "./chat-attachment-contract.ts";
import { openExistingDirectoryPathAt, readFileAtBoundedResult, writeFileExclusiveAt } from "./directory-fd.ts";
import {
  PROJECT_FILE_GENERATED_ARTIFACTS_WORKSPACE_BUCKET,
  PROJECT_FILE_REFERENCES_WORKSPACE_BUCKET,
  PROJECT_FILE_UPLOADS_WORKSPACE_BUCKET,
  projectFileWorkspacePath,
} from "./prompt-attachments.ts";
import {
  WORKSPACE_DELETE_AUTHORITY,
  WORKSPACE_DELETE_AUTHORITY_METADATA_KEY,
  WORKSPACE_SYNC_SOURCE_KINDS,
} from "./workspace-deletion-contract.ts";
import { authorizeWorkspaceSyncProjection } from "./workspace-sync-admission.ts";

const log = createLogger("workspace-sync-deletions");

type IsWorkspaceSyncOwnedPath = (path: string) => boolean;

interface UnownedWorkspaceFileRow {
  id: string;
  kind: string;
  name: string;
  purpose: string | null;
  source_path: string;
  workspace_model_enabled: boolean;
  chat_attachment_durability: ChatAttachmentDurability;
  upload_status: string | null;
  storage_path: string | null;
  size_bytes: number | string | null;
  checksum_sha256: string | null;
}

/**
 * The three durability states a chat-attachment row can be in, named once so
 * producer (SQL) and consumer (TypeScript) cannot drift.
 *
 * `workspace-chat-attachment-projection.ts` writes `current_version_id` and
 * flips `upload_status` to `'active'` in the same UPDATE inside the projection
 * transaction, so for a chat attachment those two columns move together — and
 * they are the only thing that separates the two populations that both look
 * like "a file the workspace scan cannot find":
 *
 * - `never_projected` — still `'pending'` (awaiting turn pickup) or `'failed'`.
 *   Durable projection never happened, so there is nothing to restore and
 *   nothing was lost from the workspace.
 * - `version_missing` — `'active'`, so the row WAS durably projected, but its
 *   `project_file_versions` row is gone (`current_version_id` is
 *   `ON DELETE SET NULL`). This is a genuine integrity failure and must keep
 *   failing loudly (#1579); treating it as an in-flight upload would silently
 *   drop a file the user really had.
 * - `durable` — `'active'` with a version row; the ordinary restorable shape.
 */
const CHAT_ATTACHMENT_DURABILITY = {
  durable: "durable",
  neverProjected: "never_projected",
  versionMissing: "version_missing",
} as const;
type ChatAttachmentDurability = (typeof CHAT_ATTACHMENT_DURABILITY)[keyof typeof CHAT_ATTACHMENT_DURABILITY];

/**
 * The single expression that answers "is this chat attachment durable?" for
 * every call site in this module. `restoreUnownedTouchedWorkspaceFiles`
 * selects it as a column; `softDeleteTouchedChatAttachmentFiles` filters on it.
 * Requires a `pf` alias for `project_files`.
 */
const CHAT_ATTACHMENT_DURABILITY_SQL = `CASE
         WHEN pf.upload_status IS DISTINCT FROM 'active' THEN '${CHAT_ATTACHMENT_DURABILITY.neverProjected}'
         WHEN pf.current_version_id IS NULL THEN '${CHAT_ATTACHMENT_DURABILITY.versionMissing}'
         ELSE '${CHAT_ATTACHMENT_DURABILITY.durable}'
       END`;

/**
 * True only for a chat attachment whose durable projection never happened, so
 * the workspace scan is looking at a file that was never on disk rather than
 * at one that went missing. Deliberately excludes `version_missing`.
 */
function isNeverProjectedChatAttachment(candidate: UnownedWorkspaceFileRow): boolean {
  return (
    candidate.purpose === CHAT_ATTACHMENT_UPLOAD_PURPOSE &&
    candidate.chat_attachment_durability === CHAT_ATTACHMENT_DURABILITY.neverProjected
  );
}

/** Named log event so production log search has one stable string to key on. */
const SKIPPED_NEVER_PROJECTED_UPLOAD_EVENT = "workspace_restore_skipped_never_projected_upload";

export interface RestoredUnownedWorkspaceFiles {
  confirmationRequiredPaths: string[];
  restoredPaths: string[];
  /**
   * Chat attachments the scan could not find and deliberately left alone
   * because durable projection never happened for them. Surfaced so the turn
   * summary can count them instead of the signal living only in a log line.
   */
  skippedNeverProjectedPaths: string[];
}

export async function listMissingUnownedWorkspaceFilePaths(
  pool: PgPool,
  projectId: string,
  scannedPaths: ReadonlySet<string>,
  isWorkspaceSyncOwnedPath: IsWorkspaceSyncOwnedPath,
): Promise<Set<string>> {
  const candidates = await pool.query<{ source_path: string | null }>(
    `SELECT pf.metadata ->> 'source_path' AS source_path
       FROM project_files pf
       JOIN projects p ON p.id = pf.project_id
      WHERE pf.project_id = $1
        AND p.workspace_model_enabled IS TRUE
        AND pf.deleted_at IS NULL
        AND pf.purpose = $2
        AND pf.metadata ? 'source_path'`,
    [projectId, CHAT_ATTACHMENT_UPLOAD_PURPOSE],
  );
  return new Set(
    candidates.rows.flatMap(({ source_path: path }) =>
      path && !scannedPaths.has(path) && isWorkspaceSyncOwnedPath(path) ? [path] : [],
    ),
  );
}

/**
 * Every live file whose workspace path a complete scan did not find, whoever produced it: what a
 * chat that holds its deletions restores ({@link restoreUnownedTouchedWorkspaceFiles}).
 */
export async function listMissingWorkspaceFilePaths(
  pool: PgPool,
  projectId: string,
  scannedPaths: ReadonlySet<string>,
  isWorkspaceSyncOwnedPath: IsWorkspaceSyncOwnedPath,
): Promise<Set<string>> {
  const candidates = await pool.query<{ source_path: string | null }>(
    `SELECT pf.metadata ->> 'source_path' AS source_path
       FROM project_files pf
      WHERE pf.project_id = $1
        AND pf.deleted_at IS NULL
        AND pf.metadata ? 'source_path'`,
    [projectId],
  );
  return new Set(
    candidates.rows.flatMap(({ source_path: path }) =>
      path && !scannedPaths.has(path) && isWorkspaceSyncOwnedPath(path) ? [path] : [],
    ),
  );
}

export async function softDeleteMissingWorkspaceSyncFiles(
  pool: PgPool,
  projectId: string,
  scannedPaths: ReadonlySet<string>,
  isWorkspaceSyncOwnedPath: IsWorkspaceSyncOwnedPath,
  assertMutationAllowed?: () => void,
): Promise<string[]> {
  const deletedPaths: string[] = [];
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await authorizeWorkspaceSyncProjection(client);
    const candidates = await client.query<{ id: string; source_path: string | null }>(
      `SELECT id, metadata ->> 'source_path' AS source_path
         FROM project_files
        WHERE project_id = $1
          AND deleted_at IS NULL
          AND metadata ->> 'source_kind' = ANY($2::text[])
          AND purpose IS DISTINCT FROM $3
          AND metadata ? 'source_path'
        FOR UPDATE`,
      [projectId, WORKSPACE_SYNC_SOURCE_KINDS, CHAT_ATTACHMENT_UPLOAD_PURPOSE],
    );
    for (const candidate of candidates.rows) {
      if (!candidate.source_path || scannedPaths.has(candidate.source_path)) continue;
      if (!isWorkspaceSyncOwnedPath(candidate.source_path)) continue;
      assertMutationAllowed?.();
      const deleted = await client.query<{ id: string }>(
        `UPDATE project_files
            SET deleted_at = NOW(),
                metadata = metadata || jsonb_build_object($3::text, $4::text)
          WHERE id = $1
            AND project_id = $2
            AND deleted_at IS NULL
        RETURNING id`,
        [candidate.id, projectId, WORKSPACE_DELETE_AUTHORITY_METADATA_KEY, WORKSPACE_DELETE_AUTHORITY.workspaceScan],
      );
      if (deleted.rows.length > 0) deletedPaths.push(candidate.source_path);
    }
    assertMutationAllowed?.();
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  return deletedPaths;
}

export async function softDeleteTouchedWorkspaceSyncFiles(
  pool: PgPool,
  projectId: string,
  deletedPaths: ReadonlySet<string>,
  workspaceRootFd: number,
  ownerTaskId: string | null,
  isWorkspaceSyncOwnedPath: IsWorkspaceSyncOwnedPath,
  assertMutationAllowed?: () => void,
): Promise<string[]> {
  const paths = [...deletedPaths].filter(isWorkspaceSyncOwnedPath);
  if (paths.length === 0) return [];
  const committedDeletedPaths: string[] = [];
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await authorizeWorkspaceSyncProjection(client);
    const candidates = await client.query<{ id: string; source_path: string | null }>(
      `SELECT id, metadata ->> 'source_path' AS source_path
         FROM project_files
        WHERE project_id = $1
          AND deleted_at IS NULL
          AND metadata ->> 'source_kind' = ANY($2::text[])
          AND metadata ->> 'source_path' = ANY($3::text[])
          AND ($4::uuid IS NULL OR metadata ->> 'task_id' = $4::text)
        FOR UPDATE`,
      [projectId, WORKSPACE_SYNC_SOURCE_KINDS, paths, ownerTaskId],
    );
    for (const candidate of candidates.rows) {
      if (!candidate.source_path) continue;
      const current = readFileAtBoundedResult(workspaceRootFd, candidate.source_path, 0);
      if (current.kind !== "absent") continue;
      assertMutationAllowed?.();
      const deleted = await client.query<{ id: string }>(
        `UPDATE project_files
            SET deleted_at = NOW(),
                metadata = metadata || jsonb_build_object($3::text, $4::text)
          WHERE id = $1
            AND project_id = $2
            AND deleted_at IS NULL
        RETURNING id`,
        [candidate.id, projectId, WORKSPACE_DELETE_AUTHORITY_METADATA_KEY, WORKSPACE_DELETE_AUTHORITY.workspaceScan],
      );
      if (deleted.rows.length > 0) committedDeletedPaths.push(candidate.source_path);
    }
    assertMutationAllowed?.();
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  return committedDeletedPaths;
}

/**
 * An exact turn-scoped deletion is direct agent intent, including for a
 * user-uploaded chat attachment. Preserve the durable version and project-file
 * identity as the standard restorable tombstone; whole-root scans deliberately
 * do not call this path, so an incomplete scan cannot mass-delete uploads.
 */
export async function softDeleteTouchedChatAttachmentFiles(
  pool: PgPool,
  projectId: string,
  deletedPaths: ReadonlySet<string>,
  workspaceRootFd: number,
  assertMutationAllowed?: () => void,
): Promise<string[]> {
  if (deletedPaths.size === 0) return [];
  const legacyProjectedFileIds = [...deletedPaths].flatMap((path) => {
    const id = legacyProjectedFileId(path);
    return id ? [id] : [];
  });
  const committedDeletedPaths: string[] = [];
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await authorizeWorkspaceSyncProjection(client);
    const candidates = await client.query<
      Pick<UnownedWorkspaceFileRow, "id" | "kind" | "name" | "source_path" | "workspace_model_enabled">
    >(
      `/* workspace_touched_chat_attachment_deletion_candidates */
       SELECT pf.id, pf.kind, pf.name,
              pf.metadata ->> 'source_path' AS source_path,
              p.workspace_model_enabled
         FROM project_files pf
         JOIN projects p ON p.id = pf.project_id
        WHERE pf.project_id = $1
          AND pf.deleted_at IS NULL
          AND (${CHAT_ATTACHMENT_DURABILITY_SQL}) = '${CHAT_ATTACHMENT_DURABILITY.durable}'
          AND pf.purpose = $4
          AND (
            (p.workspace_model_enabled IS TRUE AND pf.metadata ->> 'source_path' = ANY($2::text[]))
            OR
            (p.workspace_model_enabled IS NOT TRUE AND pf.id = ANY($3::uuid[]))
          )
        FOR UPDATE OF pf`,
      [projectId, [...deletedPaths], legacyProjectedFileIds, CHAT_ATTACHMENT_UPLOAD_PURPOSE],
    );
    for (const candidate of candidates.rows) {
      const workspacePath = projectFileWorkspacePath({
        id: candidate.id,
        kind: candidate.kind,
        name: candidate.name,
        workspaceModelEnabled: candidate.workspace_model_enabled,
        canonicalRelativePath: candidate.source_path,
      });
      if (!deletedPaths.has(workspacePath)) continue;
      const current = readFileAtBoundedResult(workspaceRootFd, workspacePath, 0);
      if (current.kind !== "absent") continue;
      assertMutationAllowed?.();
      const deleted = await client.query<{ id: string }>(
        `UPDATE project_files
            SET deleted_at = NOW(),
                metadata = metadata || jsonb_build_object($3::text, $4::text)
          WHERE id = $1
            AND project_id = $2
            AND deleted_at IS NULL
        RETURNING id`,
        [candidate.id, projectId, WORKSPACE_DELETE_AUTHORITY_METADATA_KEY, WORKSPACE_DELETE_AUTHORITY.workspaceScan],
      );
      if (deleted.rows.length > 0) committedDeletedPaths.push(workspacePath);
    }
    assertMutationAllowed?.();
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  return committedDeletedPaths.sort((left, right) => left.localeCompare(right));
}

/**
 * Restores durable user-owned files that an agent removed from its sandbox.
 * The live project-file row is locked while its exact version is verified and
 * re-materialized, so a concurrent user delete cannot race the restoration.
 * `includeWorkspaceOwned` also restores what the workspace itself produced: a chat
 * whose deletions are held (a Marketplace talent's) puts every removed file back.
 */
export async function restoreUnownedTouchedWorkspaceFiles(
  pool: PgPool,
  projectId: string,
  deletedPaths: ReadonlySet<string>,
  workspaceRootFd: number,
  storage: StorageDriver,
  isWorkspaceSyncOwnedPath: IsWorkspaceSyncOwnedPath,
  options: { includeWorkspaceOwned?: boolean; assertMutationAllowed?: () => void } = {},
): Promise<RestoredUnownedWorkspaceFiles> {
  const paths = [...deletedPaths].filter(isWorkspaceSyncOwnedPath);
  if (paths.length === 0) return { confirmationRequiredPaths: [], restoredPaths: [], skippedNeverProjectedPaths: [] };
  const legacyProjectedFileIds = paths.flatMap((path) => {
    const id = legacyProjectedFileId(path);
    return id ? [id] : [];
  });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await authorizeWorkspaceSyncProjection(client);
    const candidates = await client.query<UnownedWorkspaceFileRow>(
      `/* workspace_unowned_deletion_candidates */
       SELECT pf.id, pf.kind, pf.name, pf.purpose,
              pf.metadata ->> 'source_path' AS source_path,
              p.workspace_model_enabled, pf.upload_status,
              ${CHAT_ATTACHMENT_DURABILITY_SQL} AS chat_attachment_durability,
              pfv.storage_path, pfv.size_bytes, pfv.checksum_sha256
         FROM project_files pf
         JOIN projects p ON p.id = pf.project_id
         LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
        WHERE pf.project_id = $1
          AND pf.deleted_at IS NULL
          AND pf.metadata ? 'source_path'
          AND (
            (p.workspace_model_enabled IS TRUE AND pf.metadata ->> 'source_path' = ANY($2::text[]))
            OR
            (p.workspace_model_enabled IS NOT TRUE AND pf.id = ANY($4::uuid[]))
          )
          AND (
            $6::boolean
            OR pf.purpose = $5
            OR NOT (COALESCE(pf.metadata ->> 'source_kind', '') = ANY($3::text[]))
          )
        FOR SHARE OF pf`,
      [
        projectId,
        paths,
        WORKSPACE_SYNC_SOURCE_KINDS,
        legacyProjectedFileIds,
        CHAT_ATTACHMENT_UPLOAD_PURPOSE,
        options.includeWorkspaceOwned === true,
      ],
    );
    const confirmationRequiredPaths: string[] = [];
    const restoredPaths: string[] = [];
    const skippedNeverProjectedPaths: string[] = [];
    for (const candidate of candidates.rows) {
      const workspacePath = projectFileWorkspacePath({
        id: candidate.id,
        kind: candidate.kind,
        name: candidate.name,
        workspaceModelEnabled: candidate.workspace_model_enabled,
        canonicalRelativePath: candidate.source_path,
      });
      if (!deletedPaths.has(workspacePath)) continue;
      if (isNeverProjectedChatAttachment(candidate)) {
        // The upload pipeline stamps `metadata.source_path` at upload-init but
        // only creates the durable `project_file_versions` row (and flips
        // `upload_status` to 'active') when the owning turn projects the
        // attachment into the workspace. A complete-project scan sees such a
        // row as "missing" even though it was never on disk. Nothing was
        // lost, so neither restoring nor tombstoning it is right — skip it,
        // and say only what is true: some of these rows are still awaiting
        // turn pickup, others are `failed` or long abandoned and will never be
        // projected at all, and nothing here cleans them up.
        skippedNeverProjectedPaths.push(workspacePath);
        log.warn("chat attachment has no durable workspace projection; skipping restore", {
          event: SKIPPED_NEVER_PROJECTED_UPLOAD_EVENT,
          fileId: candidate.id,
          workspacePath,
          uploadStatus: candidate.upload_status,
          // Deliberately says nothing about blob storage. `metadata.source_path`
          // is stamped at upload-init, BEFORE any bytes are streamed, so this
          // warn also fires for rows whose client never ran the PUT and for
          // size-cap/ENOSPC rows whose temp file was already unlinked. Claiming
          // "the bytes are still in storage" would be false for both.
          detail: "durable projection never happened for this row; nothing was restored and nothing was deleted",
        });
        continue;
      }
      if (candidate.purpose === CHAT_ATTACHMENT_UPLOAD_PURPOSE) {
        options.assertMutationAllowed?.();
        await client.query(
          `UPDATE project_files
              SET metadata = metadata || jsonb_build_object('source_kind', $2::text)
            WHERE id = $1`,
          [candidate.id, CHAT_ATTACHMENT_UPLOAD_PURPOSE],
        );
      }
      confirmationRequiredPaths.push(workspacePath);
      const expectedSize = parseExpectedSize(candidate.size_bytes);
      const expectedChecksum = candidate.checksum_sha256?.toLowerCase() ?? null;
      if (
        !candidate.storage_path ||
        expectedSize === null ||
        !expectedChecksum ||
        !/^[a-f0-9]{64}$/.test(expectedChecksum)
      ) {
        throw new Error(`User-uploaded workspace file has no verified durable version: ${workspacePath}`);
      }
      const current = readFileAtBoundedResult(workspaceRootFd, workspacePath, expectedSize);
      if (current.kind !== "absent") {
        if (current.kind === "untrusted" && current.reason === "unsafe") {
          throw new Error(`User-uploaded workspace path is unsafe to restore: ${workspacePath}`);
        }
        continue;
      }
      const bytes = await readStorageBytesBounded(storage, candidate.storage_path, expectedSize);
      const checksum = createHash("sha256").update(bytes).digest("hex");
      if (checksum !== expectedChecksum) {
        throw new Error(`User-uploaded workspace file checksum mismatch: ${workspacePath}`);
      }
      options.assertMutationAllowed?.();
      try {
        writeFileExclusiveAt(workspaceRootFd, workspacePath, bytes);
        restoredPaths.push(workspacePath);
      } catch (error) {
        const after = readFileAtBoundedResult(workspaceRootFd, workspacePath, expectedSize);
        if (after.kind === "absent") throw error;
        if (after.kind === "untrusted" && after.reason === "unsafe") {
          throw new Error(`User-uploaded workspace path changed unsafely during restore: ${workspacePath}`, {
            cause: error,
          });
        }
      }
    }
    options.assertMutationAllowed?.();
    await client.query("COMMIT");
    return {
      confirmationRequiredPaths: confirmationRequiredPaths.sort((left, right) => left.localeCompare(right)),
      restoredPaths: restoredPaths.sort((left, right) => left.localeCompare(right)),
      skippedNeverProjectedPaths: skippedNeverProjectedPaths.sort((left, right) => left.localeCompare(right)),
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

const LEGACY_PROJECT_FILE_BUCKETS = [
  PROJECT_FILE_UPLOADS_WORKSPACE_BUCKET,
  PROJECT_FILE_GENERATED_ARTIFACTS_WORKSPACE_BUCKET,
  PROJECT_FILE_REFERENCES_WORKSPACE_BUCKET,
] as const;
const PROJECT_FILE_ID_PREFIX_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:-|\/)/i;

function legacyProjectedFileId(path: string): string | null {
  for (const bucket of LEGACY_PROJECT_FILE_BUCKETS) {
    const prefix = `${bucket}/`;
    if (!path.startsWith(prefix)) continue;
    const match = PROJECT_FILE_ID_PREFIX_RE.exec(path.slice(prefix.length));
    return match?.[1] ?? null;
  }
  return null;
}

function parseExpectedSize(value: number | string | null): number | null {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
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
      if (nextTotal > expectedSize) throw new Error("Durable user-upload bytes exceed their recorded size");
      bytes.set(next.value, total);
      total = nextTotal;
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (total !== expectedSize) throw new Error("Durable user-upload bytes do not match their recorded size");
  return bytes;
}

/**
 * Tombstones folder rows whose directories no longer exist in the retained
 * workspace. Candidates are the ancestor chains of the sync's deleted file
 * paths, processed deepest-first so an emptied chain collapses bottom-up
 * (`rmdir a/b/c a/b a` in one turn tombstones all three rows).
 *
 * Matches `delete_folder` semantics: only live children block a tombstone.
 * Restorable file tombstones under the folder do not — file restore already
 * revives the tombstoned ancestor chain.
 */
export async function softDeleteRemovedWorkspaceSyncFolders(
  pool: PgPool,
  projectId: string,
  deletedFilePaths: Iterable<string>,
  deletedDirectoryPaths: Iterable<string>,
  workspaceRootFd: number,
  assertMutationAllowed?: () => void,
): Promise<string[]> {
  const candidates = [...new Set([...collectAncestorDirectories(deletedFilePaths), ...deletedDirectoryPaths])]
    .filter((dirPath) => !directoryExistsAt(workspaceRootFd, dirPath))
    .sort((left, right) => right.split("/").length - left.split("/").length || left.localeCompare(right));
  if (candidates.length === 0) return [];
  const tombstonedPaths: string[] = [];
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await authorizeWorkspaceSyncProjection(client);
    for (const dirPath of candidates) {
      const folderId = await resolveLiveFolderIdByPath(client, projectId, dirPath);
      if (!folderId) continue;
      if (await hasLiveFolderChildren(client, projectId, folderId)) continue;
      assertMutationAllowed?.();
      const updated = await client.query<{ id: string }>(
        `UPDATE project_folders
            SET deleted_at = NOW()
          WHERE id = $1
            AND project_id = $2
            AND deleted_at IS NULL
        RETURNING id`,
        [folderId, projectId],
      );
      if (updated.rows.length > 0) tombstonedPaths.push(dirPath);
    }
    assertMutationAllowed?.();
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  return tombstonedPaths;
}

/** Deepest-first unique ancestor directories of the given file paths. */
function collectAncestorDirectories(paths: Iterable<string>): string[] {
  const directories = new Set<string>();
  for (const path of paths) {
    const segments = path.split("/").slice(0, -1);
    for (let depth = segments.length; depth > 0; depth--) {
      directories.add(segments.slice(0, depth).join("/"));
    }
  }
  directories.delete("");
  return [...directories].sort(
    (left, right) => right.split("/").length - left.split("/").length || left.localeCompare(right),
  );
}

function directoryExistsAt(workspaceRootFd: number, dirPath: string): boolean {
  try {
    const fd = openExistingDirectoryPathAt(workspaceRootFd, dirPath);
    if (fd === null) return false;
    closeSync(fd);
    return true;
  } catch {
    // An unresolvable path must never be treated as a removed directory.
    return true;
  }
}

async function resolveLiveFolderIdByPath(
  client: Pick<PoolClient, "query">,
  projectId: string,
  dirPath: string,
): Promise<string | null> {
  let parentFolderId: string | null = null;
  for (const segment of dirPath.split("/")) {
    const found: { rows: Array<{ id: string }> } = await client.query<{ id: string }>(
      `SELECT id
         FROM project_folders
        WHERE project_id = $1
          AND parent_folder_id IS NOT DISTINCT FROM $2
          AND lower(name) = lower($3)
          AND deleted_at IS NULL
        LIMIT 1`,
      [projectId, parentFolderId, segment],
    );
    if (!found.rows[0]) return null;
    parentFolderId = found.rows[0].id;
  }
  return parentFolderId;
}

async function hasLiveFolderChildren(
  client: Pick<PoolClient, "query">,
  projectId: string,
  folderId: string,
): Promise<boolean> {
  const childFolders = await client.query<{ id: string }>(
    `SELECT id
       FROM project_folders
      WHERE project_id = $1
        AND parent_folder_id = $2
        AND deleted_at IS NULL
      LIMIT 1`,
    [projectId, folderId],
  );
  if (childFolders.rows.length > 0) return true;
  const childFiles = await client.query<{ id: string }>(
    `SELECT id
       FROM project_files
      WHERE project_id = $1
        AND parent_folder_id = $2
        AND deleted_at IS NULL
      LIMIT 1`,
    [projectId, folderId],
  );
  return childFiles.rows.length > 0;
}
