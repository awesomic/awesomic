import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename } from "node:path";
import type { PoolClient } from "pg";
import type {
  AutoPublishGeneratedArtifactSiteArgs,
  AutoPublishGeneratedArtifactSiteResult,
  AutoPublishStudioSiteArgs,
  AutoPublishStudioSiteResult,
} from "@/api/lib/site-auto-publish.ts";
import type { PgPool } from "@/db/pool.ts";
import { buildProjectFileReadyEvent, type ProjectEventBus } from "@/events/project-event-bus.ts";
import { candidateNamesForPath, resolveProjectFilePathEntry } from "@/project-files/project-file-path.ts";
import { lockProjectFilePath } from "@/project-files/project-file-path-lock.ts";
import { externalTalentAuthoredChatSql } from "@/projects/external-talent-access.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { buildFileKey, getStorageDriver } from "@/storage/index.ts";
import { isSafePathSegment } from "@/workspace-rollout/workspace-project-files-projection.ts";
import { CHAT_ATTACHMENT_UPLOAD_PURPOSE } from "./chat-attachment-contract.ts";
import {
  DIRECTORY_OPEN_FLAGS,
  openExistingDirectoryPathAt,
  readFileAtBoundedResult,
  replaceFileInDirectoryIfBound,
} from "./directory-fd.ts";
import { TURN_TIMING_FIELD_NAMES, type TurnTimingMarks } from "./turn-timing.ts";
import { resolveTurnTouchedFilesAt, type TurnTouchedFile } from "./turn-touched-files.ts";
import {
  type DescriptorBoundWorkspaceFile,
  detectMime,
  isIgnoredWorkspacePath,
  listWorkspaceFilesAt,
  resolveClaimedWorkspaceMode,
  type WorkspaceFile,
} from "./workspace.ts";
import { computeDedupHash } from "./workspace-dedup.ts";
import {
  readWorkspaceDeleteAuthority,
  WORKSPACE_DELETE_AUTHORITY,
  WORKSPACE_DELETE_AUTHORITY_METADATA_KEY,
  type WorkspaceSyncSourceKind as WorkspaceSyncContractSourceKind,
} from "./workspace-deletion-contract.ts";
import { maxWorkspaceFileBytes } from "./workspace-file-limits.ts";
import {
  hostWorkspaceIgnoreFileReader,
  loadProjectIgnoreRules,
  NO_WORKSPACE_IGNORE_RULES,
  type WorkspaceIgnoreRules,
} from "./workspace-ignore-rules.ts";
import { reconcileWorkspaceSeedForSync } from "./workspace-seed-file.ts";
import {
  isWorkspaceSeedPath,
  loadWorkspaceSeedStateForSession,
  type WorkspaceSeedStateSelection,
} from "./workspace-seed-state.ts";
import { authorizeWorkspaceSyncProjection } from "./workspace-sync-admission.ts";
import {
  listMissingUnownedWorkspaceFilePaths,
  listMissingWorkspaceFilePaths,
  restoreUnownedTouchedWorkspaceFiles,
  softDeleteMissingWorkspaceSyncFiles,
  softDeleteRemovedWorkspaceSyncFolders,
  softDeleteTouchedChatAttachmentFiles,
  softDeleteTouchedWorkspaceSyncFiles,
} from "./workspace-sync-deletions.ts";
import { publishPreparedWorkspaceSites } from "./workspace-sync-publish.ts";

export type WorkspaceSyncSourceKind = WorkspaceSyncContractSourceKind;

const log = createLogger("workspace-sync");
export const WORKSPACE_DURABLE_READ_PROVENANCE_METADATA_KEY = "workspace_read_provenance";
export const WORKSPACE_DURABLE_READ_PROVENANCE = {
  descriptorBoundSingleLink: "descriptor_bound_single_link",
  validatedRequestBody: "validated_request_body",
  /**
   * The Files mirror of a project Drive: bytes read in the VM through no-follow
   * descriptors from a regular file on the project's own Drive (a separate
   * filesystem, so no hard link reaches outside it).
   */
  projectDriveMirror: "project_drive_mirror",
} as const;
const TRUSTED_WORKSPACE_DURABLE_READ_PROVENANCE: ReadonlySet<string> = new Set(
  Object.values(WORKSPACE_DURABLE_READ_PROVENANCE),
);

export interface WorkspaceSyncInput {
  taskId: string;
  sessionId?: string | null;
  checkpointId?: string | null;
  sourceRunId?: string | null;
  cwdPath: string;
  sourceKind: WorkspaceSyncSourceKind;
  storage?: StorageDriver;
  maxFileBytes?: number;
  allowEmpty?: boolean;
  autoPublishSites?: boolean;
  autoPublishGeneratedSite?: (
    args: AutoPublishGeneratedArtifactSiteArgs,
  ) => Promise<AutoPublishGeneratedArtifactSiteResult>;
  autoPublishFolderSite?: (args: AutoPublishStudioSiteArgs) => Promise<AutoPublishStudioSiteResult>;
  timingMarks?: TurnTimingMarks;
  /** Exact per-turn paths. Project workspaces must never infer ownership from a whole-root scan. */
  touchedFiles?: readonly TurnTouchedFile[];
  /**
   * Aborts when the project save lock this sync runs under is lost. Checked
   * before every Files write, so a sync whose lock a sibling chat may now hold
   * stops instead of saving alongside it.
   */
  saveFence?: AbortSignal;
  /** Held-lock assertion for callers whose lock API exposes loss as a callback rather than an AbortSignal. */
  assertSaveFence?: () => void;
}

function assertWorkspaceSyncFence(input: WorkspaceSyncInput): void {
  input.saveFence?.throwIfAborted();
  input.assertSaveFence?.();
}

export interface WorkspaceSyncResult {
  projectId: string | null;
  synced: number;
  syncedPaths: string[];
  confirmedPaths: string[];
  /** Paths tombstoned by this committed sync transaction. */
  deletedPaths: string[];
  /** Folder paths tombstoned because their workspace directories were removed. */
  deletedFolderPaths: string[];
  /** Folder chains projected because the agent created empty workspace directories. */
  createdFolderPaths: string[];
  /** User-owned paths an agent tried to delete without server confirmation. */
  unownedDeletionPaths?: string[];
  /** Subset restored from their checksum-verified durable version. */
  restoredUnownedDeletionPaths?: string[];
  /**
   * Chat attachments the scan left alone because durable projection never
   * happened for them — neither restored nor tombstoned, and not lost.
   */
  skippedNeverProjectedUploadPaths?: string[];
  skipped: Record<string, number>;
  skippedFiles?: Array<{ path: string; reason: string }>;
  /**
   * Auto-publish failures. Asset resolution fields are set for genuine,
   * deterministic project-file failures (vs a transient storage blip) — the
   * caller uses them to surface a sanitized, non-error notice instead of
   * silently reporting the publish as successful or failing the saved turn.
   */
  autoPublishFailures?: WorkspaceSyncAutoPublishFailure[];
  /** Exact publication outcomes, including the canonical URL for a published snapshot. */
  autoPublishResults?: WorkspaceSyncAutoPublishResult[];
}

export type WorkspaceSyncAutoPublishResult = AutoPublishGeneratedArtifactSiteResult & { path: string };

export interface WorkspaceSyncAutoPublishFailure {
  path: string;
  message: string;
  ambiguousAssets?: string[];
}

export type SiteAutoPublishFailureReason = "ambiguous_generated_asset" | "other";

export function summarizeSiteAutoPublishFailures(failures: WorkspaceSyncAutoPublishFailure[] | undefined): {
  count: number;
  reasons: SiteAutoPublishFailureReason[];
} {
  const reasons = new Set<SiteAutoPublishFailureReason>();
  for (const failure of failures ?? []) {
    if (failure.ambiguousAssets?.length) reasons.add("ambiguous_generated_asset");
    else reasons.add("other");
  }
  return { count: failures?.length ?? 0, reasons: [...reasons].sort() };
}

export function countPublishedSiteUpdates(results: WorkspaceSyncAutoPublishResult[] | undefined): number {
  return results?.filter((result) => result.status === "published").length ?? 0;
}

export function buildSiteAutoPublishFailureNotice(
  failures: WorkspaceSyncAutoPublishFailure[] | undefined,
  publishedCount = 0,
): string | null {
  const count = failures?.length ?? 0;
  if (count === 0) return null;
  const noun = count === 1 ? "update" : "updates";
  const outcome =
    publishedCount > 0
      ? `Studio published ${publishedCount} site ${publishedCount === 1 ? "update" : "updates"}, but could not publish ${count} other site ${noun}.`
      : `Studio could not publish ${count} site ${noun}.`;
  return `${outcome} Failed updates did not publish new versions. Any prior live versions for those sites remain available. Ask the agent to check the site's output files and publish again.`;
}

export interface WorkspaceSyncDependencies {
  listWorkspaceFilesAt?: typeof listWorkspaceFilesAt;
  readWorkspaceFileForSyncAt?: typeof readWorkspaceFileForSyncAt;
  /** Deterministic concurrency-test seam immediately before a touched file is read. */
  beforeReadTouchedFile?: (path: string) => Promise<void>;
  /** Deterministic concurrency-test seam before touched deletions re-check the retained root. */
  beforeRecheckTouchedDeletions?: () => Promise<void>;
  /** Deterministic fence-loss seam after the complete-scan missing-path read. */
  afterListMissingWorkspaceFilePaths?: () => Promise<void>;
  /** Deterministic fence-loss seam after the durable row lookup and before host tombstone enforcement. */
  afterLoadExistingProjectFile?: (path: string) => Promise<void>;
}

export interface WorkspaceFileSyncInput {
  taskId: string;
  sessionId: string;
  path: string;
  sourceKind: WorkspaceSyncSourceKind;
  bytes: Uint8Array;
  storage?: StorageDriver;
  maxFileBytes?: number;
  /** Existing transaction used by the locked session-file PUT. */
  client?: PoolClient;
}

export interface WorkspaceFileSyncCommit {
  projectId: string;
  path: string;
  fileId: string;
  versionId: string;
  versionNumber: number;
  storagePath: string;
  changed: boolean;
}

/** Shared canonical project-file writer for trusted server-side producers. */
export interface CanonicalProjectFileWriteInput {
  teamId: string;
  projectId: string;
  path: string;
  bytes: Uint8Array;
  mimeType: string;
  /** Optional compare-and-swap guard over the durable file's current version. */
  expectedVersionId?: string;
  metadata?: Record<string, string>;
  /** An empty file is real project content (`.gitkeep`, `__init__.py`); only the Drive mirror writes one. */
  allowEmpty?: boolean;
}

export class CanonicalProjectFileVersionConflictError extends Error {
  constructor() {
    super("The canonical project file changed elsewhere");
    this.name = "CanonicalProjectFileVersionConflictError";
  }
}

/** Caller owns BEGIN/COMMIT and the producer lock authorizing this publication. */
export async function writeCanonicalProjectFileInTransaction(
  client: PoolClient,
  input: CanonicalProjectFileWriteInput,
  storage?: StorageDriver,
): Promise<{ fileId: string; versionId: string; path: string; storagePath: string; created: boolean }> {
  if (input.bytes.byteLength === 0 && !input.allowEmpty) throw new Error("Canonical project file cannot be empty");
  await authorizeWorkspaceSyncProjection(client);
  const resolvedStorage = storage ?? getStorageDriver();
  const dedupHash = computeDedupHash(input.path, input.mimeType, input.bytes);
  const result = await upsertProjectFileVersionInTransaction(client, resolvedStorage, {
    teamId: input.teamId,
    projectId: input.projectId,
    relPath: input.path,
    bytes: input.bytes,
    checksum: sha256(input.bytes),
    dedupHash,
    mimeType: input.mimeType,
    expectedVersionId: input.expectedVersionId,
    metadata: {
      source_kind: "video_studio_generation",
      source_path: input.path,
      [DEDUP_METADATA_KEY]: dedupHash,
      ...input.metadata,
    },
  });
  return {
    fileId: result.fileId,
    versionId: result.versionId,
    path: input.path,
    storagePath: result.storagePath,
    created: result.created,
  };
}

interface TaskProjectRow {
  id: string;
  team_id: string | null;
  project_id: string | null;
  created_by: string | null;
  /** A Marketplace talent's chat in a client project: a file removed in its workspace stays in Files. */
  marketplace_talent_chat: boolean;
}

type Queryable = Pick<PoolClient, "query">;

interface ExistingProjectFileRow {
  id: string;
  current_version_id: string | null;
  current_version_number: number | null;
  deleted_at: string | null;
  metadata: unknown;
  current_storage_path: string | null;
  mime_type: string | null;
  name: string;
  upload_status: string;
  purpose: string | null;
}

interface AutoPublishCandidate {
  path: string;
  sourceFileId: string;
}

export interface WorkspaceSyncAutoPublishContext {
  teamId: string;
  projectId: string;
  userId: string | null;
  candidates: AutoPublishCandidate[];
}

interface PreparedWorkspaceSync {
  result: WorkspaceSyncResult;
  autoPublishContext: WorkspaceSyncAutoPublishContext | null;
}

export function shouldSyncWorkspaceFile(
  file: Pick<WorkspaceFile, "path" | "size" | "mimeType">,
  options: { maxFileBytes?: number; allowEmpty?: boolean; projectIgnore?: WorkspaceIgnoreRules } = {},
): { ok: true } | { ok: false; reason: string } {
  const maxFileBytes = options.maxFileBytes ?? maxWorkspaceSyncFileBytes(file);
  if (!file.path?.split("/").every(isSafePathSegment)) return { ok: false, reason: "unsafe_path" };
  // The project's own `ignore` list is the same policy the bridge applies, so a
  // path that never travels never becomes a project file either.
  if (isIgnoredWorkspacePath(file.path, options.projectIgnore)) return { ok: false, reason: "provider_internal" };
  if (file.size < 0 || (file.size === 0 && !options.allowEmpty)) return { ok: false, reason: "empty" };
  if (file.size > maxFileBytes) return { ok: false, reason: "oversized" };
  return { ok: true };
}

export function maxWorkspaceSyncFileBytes(file: Pick<WorkspaceFile, "path" | "mimeType">): number {
  return maxWorkspaceFileBytes(file);
}

export type WorkspaceFileForSyncRead =
  | { kind: "trusted"; bytes: Buffer; identity: { dev: number | bigint; ino: number | bigint } }
  | { kind: "absent" }
  | { kind: "unsafe"; reason: "unsafe_path" | "oversized" };

/**
 * Reads the exact regular single-link source below a retained workspace root.
 * Parent/leaf symlinks, hard links, path replacement, and oversize candidates
 * fail closed before bytes can receive trusted durable provenance.
 */
export function readWorkspaceFileForSyncAt(
  workspaceRootFd: number,
  file: Pick<WorkspaceFile, "path" | "mimeType">,
  maxFileBytes?: number,
  descriptorRelativePath = file.path,
): WorkspaceFileForSyncRead {
  const read = readFileAtBoundedResult(
    workspaceRootFd,
    descriptorRelativePath,
    maxFileBytes ?? maxWorkspaceSyncFileBytes(file),
  );
  if (read.kind === "data") return { kind: "trusted", bytes: read.data, identity: read.identity };
  if (read.kind === "absent") return { kind: "absent" };
  return {
    kind: "unsafe",
    reason: read.reason === "oversized" ? "oversized" : "unsafe_path",
  };
}

export function hasTrustedWorkspaceDurableReadProvenance(metadata: unknown): boolean {
  const parsed = typeof metadata === "string" ? safeJsonParse(metadata) : metadata;
  if (!parsed || typeof parsed !== "object") return false;
  const provenance = (parsed as Record<string, unknown>)[WORKSPACE_DURABLE_READ_PROVENANCE_METADATA_KEY];
  return typeof provenance === "string" && TRUSTED_WORKSPACE_DURABLE_READ_PROVENANCE.has(provenance);
}

async function prepareWorkspaceSync(
  pool: PgPool,
  input: WorkspaceSyncInput,
  dependencies: WorkspaceSyncDependencies = {},
): Promise<PreparedWorkspaceSync> {
  const syncStartedAt = Date.now();
  const task = await loadTaskProject(pool, input.taskId);
  const skipped: Record<string, number> = {};
  const skippedFiles: Array<{ path: string; reason: string }> = [];
  if (!task.team_id || !task.project_id) {
    return {
      result: {
        projectId: task.project_id,
        synced: 0,
        syncedPaths: [],
        confirmedPaths: [],
        deletedPaths: [],
        deletedFolderPaths: [],
        createdFolderPaths: [],
        unownedDeletionPaths: [],
        restoredUnownedDeletionPaths: [],
        skippedNeverProjectedUploadPaths: [],
        skipped: count(skipped, "missing_project"),
      },
      autoPublishContext: null,
    };
  }

  const storage = input.storage ?? getStorageDriver();
  const workspaceMode = resolveClaimedWorkspaceMode(task.id, task.project_id, input.cwdPath);
  const isTurnScopedProjectSync = workspaceMode === "project" && input.touchedFiles !== undefined;
  const isCompleteProjectScan = workspaceMode === "project" && !isTurnScopedProjectSync;
  const scannedPaths = new Set<string>();
  let workspaceSeedState: WorkspaceSeedStateSelection = input.sessionId
    ? await loadWorkspaceSeedStateForSession(pool, input.sessionId)
    : { kind: "missing" };
  let synced = 0;
  let syncedBytes = 0;
  const syncedPaths: string[] = [];
  const confirmedPaths: string[] = [];
  const deletedPaths: string[] = [];
  let unownedDeletionPaths: string[] = [];
  let restoredUnownedDeletionPaths: string[] = [];
  let skippedNeverProjectedUploadPaths: string[] = [];
  const autoPublishCandidates = new Map<string, AutoPublishCandidate>();

  await using workspaceRoot = await open(input.cwdPath, DIRECTORY_OPEN_FLAGS);
  // The host copy, read after any pull: the file this turn's transfer applied.
  const projectIgnore = await loadProjectIgnoreRules(hostWorkspaceIgnoreFileReader(workspaceRoot.fd), {
    direction: "sync",
    task_id: input.taskId,
  });
  const ownsPath = (path: string) => isWorkspaceSyncOwnedPath(path, projectIgnore);
  const ownsUnownedTouchedPath = ownsPath;
  const listRetainedWorkspaceFiles = dependencies.listWorkspaceFilesAt ?? listWorkspaceFilesAt;
  const readRetainedWorkspaceFile = dependencies.readWorkspaceFileForSyncAt ?? readWorkspaceFileForSyncAt;
  const files: DescriptorBoundWorkspaceFile[] = [];
  let deletedTouchedPaths = new Set<string>();
  const deletedTouchedDirectoryPaths = new Set(
    (input.touchedFiles ?? [])
      .filter((entry) => entry.deleted && entry.kind === "directory")
      .map((entry) => entry.path),
  );
  const createdTouchedDirectoryPaths = [
    ...new Set(
      (input.touchedFiles ?? [])
        .filter((entry) => !entry.deleted && entry.kind === "directory")
        .map((entry) => entry.path),
    ),
  ].sort((left, right) => left.split("/").length - right.split("/").length || left.localeCompare(right));
  if (isTurnScopedProjectSync) {
    const touchedFiles = (input.touchedFiles ?? []).filter((entry) => entry.kind !== "directory");
    const resolved = resolveTurnTouchedFilesAt(workspaceRoot.fd, touchedFiles, (file) =>
      shouldSyncWorkspaceFile(file, { projectIgnore }),
    );
    files.push(...resolved.files);
    deletedTouchedPaths = resolved.deletedPaths;
    for (const skippedFile of resolved.skippedFiles) {
      count(skipped, skippedFile.reason);
      skippedFiles.push(skippedFile);
    }
  } else {
    // Ignored trees are never walked: a project that lists its dependency folder
    // must not fail a complete scan on a symlink inside it.
    files.push(
      ...(await listRetainedWorkspaceFiles(workspaceRoot.fd, {
        requireComplete: isCompleteProjectScan,
        projectIgnore,
        legacyTaskWorkspace: workspaceMode === "task",
      })),
    );
    if (workspaceMode === "task" && input.touchedFiles !== undefined) {
      deletedTouchedPaths = new Set(input.touchedFiles.filter((file) => file.deleted).map((file) => file.path));
    }
  }
  for (const file of files) {
    const boundFile = file as DescriptorBoundWorkspaceFile;
    const parentFd = openExistingDirectoryPathAt(workspaceRoot.fd, boundFile.parentPath);
    if (parentFd === null) {
      if (isCompleteProjectScan) {
        throw new Error(`Complete workspace scan lost the enumerated parent for ${file.path}`);
      }
      count(skipped, "unsafe_path");
      skippedFiles.push({ path: file.path, reason: "unsafe_path" });
      continue;
    }
    const currentParent = fstatSync(parentFd);
    if (currentParent.dev !== boundFile.parentIdentity.dev || currentParent.ino !== boundFile.parentIdentity.ino) {
      closeSync(parentFd);
      if (isCompleteProjectScan) {
        throw new Error(`Complete workspace scan detected a replaced parent for ${file.path}`);
      }
      count(skipped, "unsafe_path");
      skippedFiles.push({ path: file.path, reason: "unsafe_path" });
      continue;
    }
    try {
      if (isTurnScopedProjectSync) await dependencies.beforeReadTouchedFile?.(file.path);
      scannedPaths.add(file.path);
      if (input.sessionId && isWorkspaceSeedPath(file.path)) {
        const seedDecision = await reconcileWorkspaceSeedForSync(
          pool,
          {
            taskId: input.taskId,
            sessionId: input.sessionId,
            cwdPath: input.cwdPath,
            path: file.path,
          },
          workspaceSeedState,
        );
        workspaceSeedState = seedDecision.selection;
        if (seedDecision.reason) {
          log.info("workspace seed published as user-visible project file", {
            task_id: input.taskId,
            session_id: input.sessionId,
            path: file.path,
            reason: seedDecision.reason,
          });
        }
        if (seedDecision.suppress) {
          count(skipped, "provider_internal");
          skippedFiles.push({ path: file.path, reason: "provider_internal" });
          continue;
        }
      }
      const decision = shouldSyncWorkspaceFile(file, {
        maxFileBytes: input.maxFileBytes,
        allowEmpty: input.allowEmpty ?? false,
        projectIgnore,
      });
      if (!decision.ok) {
        count(skipped, decision.reason);
        skippedFiles.push({ path: file.path, reason: decision.reason });
        continue;
      }
      const source = readRetainedWorkspaceFile(parentFd, file, input.maxFileBytes, basename(file.path));
      if (source.kind !== "trusted") {
        const reason = source.kind === "absent" ? "unsafe_path" : source.reason;
        if (isCompleteProjectScan) {
          throw new Error(`Complete workspace scan became incomplete while reading ${file.path}: ${reason}`);
        }
        count(skipped, reason);
        skippedFiles.push({ path: file.path, reason });
        continue;
      }
      if (source.identity.dev !== boundFile.fileIdentity.dev || source.identity.ino !== boundFile.fileIdentity.ino) {
        if (isCompleteProjectScan) {
          throw new Error(`Complete workspace scan detected a replaced file at ${file.path}`);
        }
        count(skipped, "unsafe_path");
        skippedFiles.push({ path: file.path, reason: "unsafe_path" });
        continue;
      }
      const bytes = source.bytes;
      const checksum = sha256(bytes);
      const mimeType = file.mimeType || detectMime(file.path);
      // Dedup on the CANONICAL content (normalized HTML), not raw bytes: the agent
      // re-emits the whole file each turn with cosmetic diffs (indentation,
      // comments) that must not spawn a version. Raw bytes are still what we store.
      const dedupHash = computeDedupHash(file.path, mimeType, bytes);
      const existing = await loadExistingProjectFile(pool, task.project_id, file.path);
      await dependencies.afterLoadExistingProjectFile?.(file.path);
      if (isAuthoritativeTombstone(existing)) {
        assertWorkspaceSyncFence(input);
        replaceFileInDirectoryIfBound(parentFd, basename(file.path), source.identity, source.bytes, null);
        count(skipped, "deleted");
        skippedFiles.push({ path: file.path, reason: "deleted" });
        continue;
      }
      if (!existing && (await hasProjectFileForSourcePathWithChecksum(pool, task.project_id, checksum, file.path))) {
        count(skipped, "duplicate_content");
        skippedFiles.push({ path: file.path, reason: "duplicate_content" });
        continue;
      }
      let upserted: UpsertProjectFileVersionResult;
      assertWorkspaceSyncFence(input);
      try {
        upserted = await upsertProjectFileVersion(
          pool,
          storage,
          {
            teamId: task.team_id,
            projectId: task.project_id,
            relPath: file.path,
            bytes,
            checksum,
            dedupHash,
            mimeType,
            metadata: {
              source_kind: input.sourceKind,
              task_id: input.taskId,
              ...(input.sessionId ? { session_id: input.sessionId } : {}),
              ...(input.checkpointId ? { checkpoint_id: input.checkpointId } : {}),
              ...(input.sourceRunId ? { source_run_id: input.sourceRunId } : {}),
              source_path: file.path,
              [DEDUP_METADATA_KEY]: dedupHash,
              [WORKSPACE_DURABLE_READ_PROVENANCE_METADATA_KEY]:
                WORKSPACE_DURABLE_READ_PROVENANCE.descriptorBoundSingleLink,
            },
            sourceRunId: input.sourceRunId ?? null,
          },
          () => assertWorkspaceSyncFence(input),
        );
      } catch (error) {
        if (error instanceof WorkspaceChatAttachmentReservedError) {
          count(skipped, "attachment_reserved");
          skippedFiles.push({ path: file.path, reason: "attachment_reserved" });
          confirmedPaths.push(file.path);
          continue;
        }
        if (!(error instanceof WorkspaceFileDeletedError)) throw error;
        count(skipped, "deleted");
        skippedFiles.push({ path: file.path, reason: "deleted" });
        continue;
      }
      if (input.autoPublishSites && shouldAutoPublishGeneratedArtifactSite(file.path, upserted.mimeType)) {
        autoPublishCandidates.set(file.path, { path: file.path, sourceFileId: upserted.fileId });
      }
      confirmedPaths.push(file.path);
      if (upserted.changed) {
        synced++;
        syncedBytes += bytes.byteLength;
        syncedPaths.push(file.path);
      } else {
        count(skipped, "unchanged");
        skippedFiles.push({ path: file.path, reason: "unchanged" });
      }
    } finally {
      closeSync(parentFd);
    }
  }

  assertWorkspaceSyncFence(input);
  // A talent on the Marketplace grant deletes none of the client's files. In their chat nothing is
  // tombstoned, and every file the agent removed is put back into the workspace, so a later scan
  // in another chat cannot find it missing and carry the removal through under someone else.
  const holdsDeletions = task.marketplace_talent_chat === true;
  const unownedReason = holdsDeletions ? "marketplace_talent_delete_held" : "unowned_deletion_confirmation_required";
  let restoreCandidates: ReadonlySet<string> | null = null;
  if (isCompleteProjectScan) {
    restoreCandidates = holdsDeletions
      ? await listMissingWorkspaceFilePaths(pool, task.project_id, scannedPaths, ownsPath)
      : await listMissingUnownedWorkspaceFilePaths(pool, task.project_id, scannedPaths, ownsPath);
    await dependencies.afterListMissingWorkspaceFilePaths?.();
    assertWorkspaceSyncFence(input);
    if (!holdsDeletions) {
      deletedPaths.push(
        ...(await softDeleteMissingWorkspaceSyncFiles(pool, task.project_id, scannedPaths, ownsPath, () =>
          assertWorkspaceSyncFence(input),
        )),
      );
    }
  } else if (input.touchedFiles !== undefined && deletedTouchedPaths.size > 0) {
    await dependencies.beforeRecheckTouchedDeletions?.();
    if (!holdsDeletions) {
      deletedPaths.push(
        ...(await softDeleteTouchedWorkspaceSyncFiles(
          pool,
          task.project_id,
          deletedTouchedPaths,
          workspaceRoot.fd,
          workspaceMode === "task" ? task.id : null,
          ownsPath,
          () => assertWorkspaceSyncFence(input),
        )),
      );
      deletedPaths.push(
        ...(await softDeleteTouchedChatAttachmentFiles(
          pool,
          task.project_id,
          deletedTouchedPaths,
          workspaceRoot.fd,
          () => assertWorkspaceSyncFence(input),
        )),
      );
    }
    restoreCandidates = deletedTouchedPaths;
  }
  if (restoreCandidates) {
    const unowned = await restoreUnownedTouchedWorkspaceFiles(
      pool,
      task.project_id,
      restoreCandidates,
      workspaceRoot.fd,
      storage,
      ownsUnownedTouchedPath,
      { includeWorkspaceOwned: holdsDeletions, assertMutationAllowed: () => assertWorkspaceSyncFence(input) },
    );
    // A held removal asks nobody to confirm a delete: there is none to confirm.
    unownedDeletionPaths = holdsDeletions ? [] : unowned.confirmationRequiredPaths;
    restoredUnownedDeletionPaths = unowned.restoredPaths;
    skippedNeverProjectedUploadPaths = unowned.skippedNeverProjectedPaths;
    for (const path of unowned.confirmationRequiredPaths) {
      count(skipped, unownedReason);
      skippedFiles.push({ path, reason: unownedReason });
    }
  }
  assertWorkspaceSyncFence(input);
  const createdFolderPaths =
    isTurnScopedProjectSync && createdTouchedDirectoryPaths.length > 0
      ? await createTouchedWorkspaceSyncFolders(
          pool,
          task.project_id,
          createdTouchedDirectoryPaths,
          workspaceRoot.fd,
          skipped,
          skippedFiles,
          projectIgnore,
        )
      : [];
  const deletedFolderPaths =
    workspaceMode === "project" && !holdsDeletions
      ? await softDeleteRemovedWorkspaceSyncFolders(
          pool,
          task.project_id,
          isTurnScopedProjectSync ? deletedTouchedPaths : deletedPaths,
          deletedTouchedDirectoryPaths,
          workspaceRoot.fd,
          () => assertWorkspaceSyncFence(input),
        )
      : [];
  input.timingMarks?.mark(TURN_TIMING_FIELD_NAMES.projectSyncMs, Math.max(0, Date.now() - syncStartedAt));
  input.timingMarks?.mark(TURN_TIMING_FIELD_NAMES.projectSyncFiles, synced);
  input.timingMarks?.mark(TURN_TIMING_FIELD_NAMES.projectSyncBytes, syncedBytes);
  return {
    result: {
      projectId: task.project_id,
      synced,
      syncedPaths,
      confirmedPaths,
      deletedPaths,
      deletedFolderPaths,
      createdFolderPaths,
      unownedDeletionPaths,
      restoredUnownedDeletionPaths,
      skippedNeverProjectedUploadPaths,
      skipped,
      ...(skippedFiles.length > 0 ? { skippedFiles } : {}),
    },
    autoPublishContext: input.autoPublishSites
      ? {
          teamId: task.team_id,
          projectId: task.project_id,
          userId: task.created_by,
          candidates: [...autoPublishCandidates.values()],
        }
      : null,
  };
}

export async function syncWorkspaceToProjectFiles(
  pool: PgPool,
  input: WorkspaceSyncInput,
  dependencies: WorkspaceSyncDependencies = {},
): Promise<WorkspaceSyncResult> {
  return (await prepareWorkspaceSync(pool, input, dependencies)).result;
}

/**
 * Agent-turn-only composition: durable workspace sync first, then a bounded
 * best-effort project SSE hint. The worker has already pulled sandbox bytes
 * into cwd_path before it invokes this function.
 */
export async function syncWorkspaceToProjectFilesAndPublishReady(
  pool: PgPool,
  input: WorkspaceSyncInput,
  projectEvents: ProjectEventBus,
): Promise<WorkspaceSyncResult> {
  const prepared = await prepareWorkspaceSync(pool, input);
  const result = prepared.result;
  if (result.projectId && input.sessionId) {
    const event = buildProjectFileReadyEvent({
      taskId: input.taskId,
      sessionId: input.sessionId,
      paths: [...result.confirmedPaths, ...result.deletedPaths],
    });
    if (event) {
      const publishStartedAt = Date.now();
      try {
        await projectEvents.publish(result.projectId, event);
      } catch (error) {
        log.warn("project file ready publish failed", {
          project_id: result.projectId,
          task_id: input.taskId,
          session_id: input.sessionId,
          error: String(error),
        });
      } finally {
        input.timingMarks?.mark(TURN_TIMING_FIELD_NAMES.fileReadyPublishMs, Math.max(0, Date.now() - publishStartedAt));
      }
    }
  }
  assertWorkspaceSyncFence(input);
  return publishPreparedWorkspaceSites(pool, input, prepared.result, prepared.autoPublishContext);
}

/**
 * Sync exactly one already-normalized workspace path. Unlike the general
 * agent-write scan, this explicit user-edit boundary accepts zero-byte files
 * and always returns the committed durable file/version identity, including
 * when a retry is byte-identical to the current version.
 */
export async function syncWorkspaceFileToProjectFiles(
  pool: PgPool,
  input: WorkspaceFileSyncInput,
): Promise<WorkspaceFileSyncCommit> {
  const queryable = input.client ?? pool;
  const task = await loadTaskProject(queryable, input.taskId);
  if (!task.team_id || !task.project_id) {
    throw new Error(`Task ${input.taskId} is not backed by a project`);
  }
  const storage = input.storage ?? getStorageDriver();
  const bytes = input.bytes;
  const mimeType = detectMime(input.path);
  const decision = shouldSyncWorkspaceFile(
    { path: input.path, size: bytes.byteLength, mimeType },
    {
      maxFileBytes: input.maxFileBytes,
      allowEmpty: input.sourceKind === "user_edit",
    },
  );
  if (!decision.ok) {
    throw new Error(`Workspace file ${input.path} cannot be synced: ${decision.reason}`);
  }
  const checksum = sha256(bytes);
  const dedupHash = computeDedupHash(input.path, mimeType, bytes);
  const upsertInput: UpsertProjectFileVersionInput = {
    teamId: task.team_id,
    projectId: task.project_id,
    relPath: input.path,
    bytes,
    checksum,
    dedupHash,
    mimeType,
    metadata: {
      source_kind: input.sourceKind,
      task_id: input.taskId,
      session_id: input.sessionId,
      source_path: input.path,
      [DEDUP_METADATA_KEY]: dedupHash,
      [WORKSPACE_DURABLE_READ_PROVENANCE_METADATA_KEY]: WORKSPACE_DURABLE_READ_PROVENANCE.validatedRequestBody,
    },
  };
  let upserted: UpsertProjectFileVersionResult;
  if (input.client) {
    await authorizeWorkspaceSyncProjection(input.client);
    upserted = await upsertProjectFileVersionInTransaction(input.client, storage, upsertInput);
  } else {
    upserted = await upsertProjectFileVersion(pool, storage, upsertInput);
  }
  return {
    projectId: task.project_id,
    path: input.path,
    fileId: upserted.fileId,
    versionId: upserted.versionId,
    versionNumber: upserted.versionNumber,
    storagePath: upserted.storagePath,
    changed: upserted.changed,
  };
}

async function loadTaskProject(queryable: Queryable, taskId: string): Promise<TaskProjectRow> {
  const result = await queryable.query<TaskProjectRow>(
    `SELECT id, team_id, project_id, created_by, ${externalTalentAuthoredChatSql("tasks")} AS marketplace_talent_chat
       FROM tasks
      WHERE id = $1`,
    [taskId],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`Task ${taskId} not found while syncing workspace files`);
  return row;
}

export async function loadExistingProjectFile(
  queryable: Queryable,
  projectId: string,
  relPath: string,
): Promise<ExistingProjectFileRow | null> {
  const location = await resolveProjectFileLocation(queryable, projectId, relPath, false);
  return location.existing;
}

interface ProjectFileLocation {
  name: string;
  parentFolderId: string | null;
  existing: ExistingProjectFileRow | null;
}

async function resolveProjectFileLocation(
  queryable: Queryable,
  projectId: string,
  relPath: string,
  createFolders: boolean,
): Promise<ProjectFileLocation> {
  const segments = relPath.split("/");
  const name = segments.pop();
  if (!name || !isSafePathSegment(name) || !segments.every(isSafePathSegment)) {
    throw new Error(`Workspace file ${relPath} has an unsafe durable path`);
  }
  let parentFolderId: string | null = null;
  let folderChainExists = true;
  for (const segment of segments) {
    parentFolderId = await resolveProjectFolderId(queryable, projectId, parentFolderId, segment, false);
    if (!parentFolderId) {
      folderChainExists = false;
      break;
    }
  }
  const inFolder = folderChainExists ? await loadProjectFileInFolder(queryable, projectId, name, parentFolderId) : null;
  if (inFolder && !inFolder.deleted_at) return { name, parentFolderId, existing: inFolder };
  // The same path may already live in the legacy flat form: the whole path in
  // `name`, no folder row. It is the file the user sees, so it is the row this
  // write updates — a new folder-form row beside it is a second copy of one file.
  const legacy = segments.length > 0 ? await loadLiveLegacyFlatProjectFile(queryable, projectId, relPath) : null;
  if (legacy) return { name: legacy.name, parentFolderId: null, existing: legacy };
  if (folderChainExists) return { name, parentFolderId, existing: inFolder };
  if (!createFolders) return { name, parentFolderId: null, existing: null };
  parentFolderId = null;
  for (const segment of segments) {
    parentFolderId = await resolveProjectFolderId(queryable, projectId, parentFolderId, segment, true);
  }
  return { name, parentFolderId, existing: null };
}

const EXISTING_PROJECT_FILE_COLUMNS = `pf.id, pf.current_version_id, pfv.version_number AS current_version_number,
            pf.deleted_at, pf.metadata, pf.mime_type, pf.name, pf.upload_status, pf.purpose,
            pfv.storage_path AS current_storage_path`;

async function loadProjectFileInFolder(
  queryable: Queryable,
  projectId: string,
  name: string,
  parentFolderId: string | null,
): Promise<ExistingProjectFileRow | null> {
  const result = await queryable.query<ExistingProjectFileRow>(
    `SELECT ${EXISTING_PROJECT_FILE_COLUMNS}
       FROM project_files pf
       LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
      WHERE pf.project_id = $1
        AND pf.private_chat_id IS NULL
        AND lower(pf.name) = lower($2)
        AND pf.parent_folder_id IS NOT DISTINCT FROM $3
      ORDER BY pf.deleted_at NULLS FIRST, pf.updated_at DESC
      LIMIT 1`,
    [projectId, name, parentFolderId],
  );
  return result.rows[0] ?? null;
}

/**
 * A live root-level row whose resolved path (`resolveProjectFilePathEntry`:
 * `metadata.source_path`, then bare `name`) is `relPath`, ignoring case like the
 * unique index and the folder-chain lookup — on both the name and the stamp.
 * Candidates come through indexes only, as in `findLiveProjectFilesAtPath`: a
 * stored name that is the path or a tail of it (`(project_id, lower(name))`), or
 * a case-exact stamp (the `source_path` index). A stamped row's name is the leaf
 * or another tail of its path, so a stamp in another case is still found by name.
 * Only live rows: a legacy tombstone keeps the behaviour it always had, so this
 * never blocks or revives a write by itself. Two such rows for one path: the
 * most recently updated takes the write, while site publish keeps that pair
 * ambiguous on purpose — it cannot tell which one the user means.
 */
async function loadLiveLegacyFlatProjectFile(
  queryable: Queryable,
  projectId: string,
  relPath: string,
): Promise<ExistingProjectFileRow | null> {
  const result = await queryable.query<ExistingProjectFileRow>(
    `SELECT ${EXISTING_PROJECT_FILE_COLUMNS}
       FROM project_files pf
       LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
      WHERE pf.project_id = $1
        AND pf.private_chat_id IS NULL
        AND pf.parent_folder_id IS NULL
        AND pf.deleted_at IS NULL
        AND (lower(pf.name) = ANY(ARRAY(SELECT lower(wanted) FROM unnest($3::text[]) AS wanted))
             OR pf.metadata ->> 'source_path' = $2)
      ORDER BY pf.updated_at DESC`,
    [projectId, relPath, candidateNamesForPath(relPath)],
  );
  const wanted = relPath.toLowerCase();
  return (
    result.rows.find(
      (row) =>
        resolveProjectFilePathEntry({ ...row, parent_folder_id: null }, NO_FOLDER_PATHS).path.toLowerCase() === wanted,
    ) ?? null
  );
}

const NO_FOLDER_PATHS: ReadonlyMap<string, string> = new Map();

/** Directory projection uses the same ordinary dot-path policy as project files. */
function isProjectableWorkspaceDirectoryPath(path: string): boolean {
  return !!path && path.split("/").every(isSafePathSegment);
}

function retainedDirectoryExistsAt(workspaceRootFd: number, dirPath: string): boolean {
  try {
    const fd = openExistingDirectoryPathAt(workspaceRootFd, dirPath);
    if (fd === null) return false;
    closeSync(fd);
    return true;
  } catch {
    // Fail closed: an unresolvable path is never projected as a folder.
    return false;
  }
}

/**
 * Projects agent-created EMPTY workspace directories into project_folders so a
 * bare `mkdir` chain survives the turn (file-path sync only creates folder rows
 * as a side effect of file writes). Chains reuse live rows case-insensitively
 * through resolveProjectFolderId; only directories that still exist below the
 * retained workspace root and pass the synced-path segment policy project.
 */
async function createTouchedWorkspaceSyncFolders(
  pool: PgPool,
  projectId: string,
  directoryPaths: readonly string[],
  workspaceRootFd: number,
  skipped: Record<string, number>,
  skippedFiles: Array<{ path: string; reason: string }>,
  projectIgnore: WorkspaceIgnoreRules,
): Promise<string[]> {
  const eligible: string[] = [];
  for (const path of directoryPaths) {
    if (isIgnoredWorkspacePath(path, projectIgnore, true)) continue;
    if (!isProjectableWorkspaceDirectoryPath(path) || !retainedDirectoryExistsAt(workspaceRootFd, path)) {
      count(skipped, "unsafe_path");
      skippedFiles.push({ path, reason: "unsafe_path" });
      continue;
    }
    eligible.push(path);
  }
  if (eligible.length === 0) return [];
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await authorizeWorkspaceSyncProjection(client);
    const created: string[] = [];
    for (const path of eligible) {
      let parentFolderId: string | null = null;
      for (const segment of path.split("/")) {
        parentFolderId = await resolveProjectFolderId(client, projectId, parentFolderId, segment, true);
      }
      if (parentFolderId) created.push(path);
    }
    await client.query("COMMIT");
    return created;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function resolveProjectFolderId(
  queryable: Queryable,
  projectId: string,
  parentFolderId: string | null,
  name: string,
  create: boolean,
): Promise<string | null> {
  const existing = await queryable.query<{ id: string }>(
    `SELECT id
       FROM project_folders
      WHERE project_id = $1
        AND parent_folder_id IS NOT DISTINCT FROM $2
        AND lower(name) = lower($3)
        AND deleted_at IS NULL
      LIMIT 1`,
    [projectId, parentFolderId, name],
  );
  if (existing.rows[0]) return existing.rows[0].id;
  if (!create) return null;
  const inserted = await queryable.query<{ id: string }>(
    `INSERT INTO project_folders (project_id, parent_folder_id, name)
     VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [projectId, parentFolderId, name],
  );
  if (inserted.rows[0]) return inserted.rows[0].id;
  const concurrent = await queryable.query<{ id: string }>(
    `SELECT id
       FROM project_folders
      WHERE project_id = $1
        AND parent_folder_id IS NOT DISTINCT FROM $2
        AND lower(name) = lower($3)
        AND deleted_at IS NULL
      LIMIT 1`,
    [projectId, parentFolderId, name],
  );
  if (!concurrent.rows[0]) throw new Error(`Workspace folder ${name} could not be resolved`);
  return concurrent.rows[0].id;
}

const DEDUP_METADATA_KEY = "dedup_sha256";

function readDedupHashFromMetadata(metadata: unknown): string | null {
  const obj = typeof metadata === "string" ? safeJsonParse(metadata) : metadata;
  if (obj && typeof obj === "object" && typeof (obj as Record<string, unknown>)[DEDUP_METADATA_KEY] === "string") {
    return (obj as Record<string, string>)[DEDUP_METADATA_KEY] ?? null;
  }
  return null;
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Dedup hash of the file's CURRENT stored content. Prefers the value persisted
 * in metadata; for legacy rows written before this existed (including rows with
 * a NULL checksum) it recomputes from the stored bytes so an unchanged file is
 * never treated as new. Returns null only when there is genuinely nothing to
 * compare against (no current version / unreadable blob), in which case the
 * caller creates a version.
 */
async function resolvePriorDedupHash(
  storage: StorageDriver,
  existing: Pick<ExistingProjectFileRow, "metadata" | "current_storage_path" | "mime_type" | "name">,
  fallbackMime: string,
): Promise<string | null> {
  const stored = readDedupHashFromMetadata(existing.metadata);
  if (stored) return stored;
  if (!existing.current_storage_path) return null;
  try {
    const stream = await storage.getStream(existing.current_storage_path);
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    return computeDedupHash(existing.name, existing.mime_type ?? fallbackMime, bytes);
  } catch {
    return null;
  }
}

async function hasProjectFileForSourcePathWithChecksum(
  pool: PgPool,
  projectId: string,
  checksum: string,
  sourcePath: string,
): Promise<boolean> {
  const result = await pool.query<{ id: string }>(
    `SELECT pf.id
       FROM project_files pf
       JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
      WHERE pf.project_id = $1
        AND pfv.checksum_sha256 = $2
        AND pf.metadata ->> 'source_path' = $3
        AND pf.deleted_at IS NULL
      LIMIT 1`,
    [projectId, checksum, sourcePath],
  );
  return result.rows.length > 0;
}

interface UpsertProjectFileVersionInput {
  teamId: string;
  projectId: string;
  relPath: string;
  bytes: Uint8Array;
  checksum: string;
  dedupHash: string;
  mimeType: string;
  expectedVersionId?: string;
  metadata: Record<string, string>;
  sourceRunId?: string | null;
}

interface UpsertProjectFileVersionResult {
  fileId: string;
  versionId: string;
  versionNumber: number;
  storagePath: string;
  mimeType: string;
  changed: boolean;
  created: boolean;
}

export function shouldAutoPublishGeneratedArtifactSite(relPath: string, mimeType: string): boolean {
  const name = basename(relPath).toLowerCase();
  if (mimeType !== "text/html" && !name.endsWith(".html")) return false;
  return name === "index.html" || !relPath.includes("/");
}

async function upsertProjectFileVersion(
  pool: PgPool,
  storage: StorageDriver,
  input: UpsertProjectFileVersionInput,
  assertMutationAllowed?: () => void,
): Promise<UpsertProjectFileVersionResult> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    assertMutationAllowed?.();
    await authorizeWorkspaceSyncProjection(client);
    assertMutationAllowed?.();
    const result = await upsertProjectFileVersionInTransaction(client, storage, input, assertMutationAllowed);
    assertMutationAllowed?.();
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function upsertProjectFileVersionInTransaction(
  client: Queryable,
  storage: StorageDriver,
  input: UpsertProjectFileVersionInput,
  assertMutationAllowed?: () => void,
): Promise<UpsertProjectFileVersionResult> {
  assertMutationAllowed?.();
  // Serialize canonical-tree attachment admission (FOR KEY SHARE on this row)
  // with every workspace-sync projection. The attachment becomes visible in
  // the tree and durable Files state under one project-wide ordering point.
  await client.query(`SELECT id FROM projects WHERE id = $1 FOR KEY SHARE`, [input.projectId]);
  // FOR KEY SHARE does not serialize two first inserts of one path (a chat's
  // save and a mid-turn site tool): both would miss the row and race to 23505.
  // Key on the case-folded path, the name the unique index enforces.
  await lockProjectFilePath(client, input.projectId, input.relPath);
  assertMutationAllowed?.();
  const location = await resolveProjectFileLocation(client, input.projectId, input.relPath, true);
  const existing = location.existing;
  const fileId = existing?.id ?? randomUUID();
  let projectionMetadata = input.metadata;
  if (existing) {
    await client.query(`SELECT id FROM project_files WHERE id = $1 FOR UPDATE`, [fileId]);
    const current = await client.query<{
      metadata: unknown;
      deleted_at: string | null;
      current_version_id: string | null;
      current_version_number: number | null;
      current_storage_path: string | null;
      mime_type: string | null;
      name: string;
      upload_status: string;
      purpose: string | null;
    }>(
      `SELECT pf.metadata, pf.deleted_at, pf.current_version_id, pfv.version_number AS current_version_number,
              pf.mime_type, pf.name, pf.upload_status, pf.purpose, pfv.storage_path AS current_storage_path
         FROM project_files pf
         LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
        WHERE pf.id = $1`,
      [fileId],
    );
    const row = current.rows[0];
    if (row) {
      if (input.expectedVersionId !== undefined && row.current_version_id !== input.expectedVersionId) {
        throw new CanonicalProjectFileVersionConflictError();
      }
      if (row.upload_status === "pending" && row.purpose === CHAT_ATTACHMENT_UPLOAD_PURPOSE) {
        throw new WorkspaceChatAttachmentReservedError(input.relPath);
      }
      if (row.purpose === CHAT_ATTACHMENT_UPLOAD_PURPOSE) {
        projectionMetadata = preserveChatAttachmentOwnership(row.metadata, input.metadata);
      }
      if (row.deleted_at) {
        if (readWorkspaceDeleteAuthority(row.metadata) !== WORKSPACE_DELETE_AUTHORITY.workspaceScan) {
          throw new WorkspaceFileDeletedError(input.relPath);
        }
        assertMutationAllowed?.();
        await client.query(
          `UPDATE project_files
              SET deleted_at = NULL,
                  metadata = metadata - $2
            WHERE id = $1`,
          [fileId, WORKSPACE_DELETE_AUTHORITY_METADATA_KEY],
        );
      }
      const priorDedupHash = await resolvePriorDedupHash(storage, row, input.mimeType);
      if (
        priorDedupHash !== null &&
        priorDedupHash === input.dedupHash &&
        row.current_version_id &&
        row.current_version_number !== null &&
        row.current_storage_path
      ) {
        assertMutationAllowed?.();
        await client.query(`UPDATE project_files SET metadata = $2::jsonb WHERE id = $1`, [
          fileId,
          JSON.stringify(projectionMetadata),
        ]);
        return {
          fileId,
          versionId: row.current_version_id,
          versionNumber: row.current_version_number,
          storagePath: row.current_storage_path,
          mimeType: input.mimeType,
          changed: false,
          created: false,
        };
      }
    }
  }

  if (!existing && input.expectedVersionId !== undefined) {
    throw new CanonicalProjectFileVersionConflictError();
  }

  const nextVersionResult = await client.query<{ next_version: number }>(
    `SELECT COALESCE(MAX(version_number), 0) + 1 AS next_version
       FROM project_file_versions WHERE file_id = $1`,
    [fileId],
  );
  const versionNumber = nextVersionResult.rows[0]?.next_version ?? 1;
  const storagePath = buildFileKey({
    teamId: input.teamId,
    projectId: input.projectId,
    fileId,
    versionNumber,
    originalName: basename(input.relPath),
  });
  const body = input.bytes.buffer.slice(
    input.bytes.byteOffset,
    input.bytes.byteOffset + input.bytes.byteLength,
  ) as ArrayBuffer;
  const stream = new Response(body).body;
  if (!stream) throw new Error(`Failed to create stream for ${input.relPath}`);
  await storage.put(storagePath, stream, { contentType: input.mimeType, sizeBytes: input.bytes.byteLength });
  assertMutationAllowed?.();

  if (!existing) {
    await client.query(
      `INSERT INTO project_files (
         id, project_id, name, kind, mime_type, storage_path, size_bytes,
         upload_status, metadata, parent_folder_id, source_run_id
       )
       VALUES ($1, $2, $3, 'generated_artifact', $4, $5, $6, 'active', $7::jsonb, $8, $9)`,
      [
        fileId,
        input.projectId,
        location.name,
        input.mimeType,
        storagePath,
        input.bytes.byteLength,
        JSON.stringify(input.metadata),
        location.parentFolderId,
        input.sourceRunId ?? null,
      ],
    );
  }

  const versionId = randomUUID();
  await client.query(
    `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes, checksum_sha256, change_note)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [versionId, fileId, versionNumber, storagePath, input.bytes.byteLength, input.checksum, input.metadata.source_kind],
  );
  await client.query(
    `UPDATE project_files SET storage_path = $2, size_bytes = $3, current_version_id = $4, metadata = $5::jsonb
      WHERE id = $1`,
    [fileId, storagePath, input.bytes.byteLength, versionId, JSON.stringify(projectionMetadata)],
  );
  return {
    fileId,
    versionId,
    versionNumber,
    storagePath,
    mimeType: input.mimeType,
    changed: true,
    created: !existing,
  };
}

function preserveChatAttachmentOwnership(
  existingMetadata: unknown,
  incomingMetadata: Record<string, string>,
): Record<string, string> {
  const parsed = typeof existingMetadata === "string" ? safeJsonParse(existingMetadata) : existingMetadata;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return incomingMetadata;
  const existingStrings = Object.fromEntries(
    Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  return {
    ...existingStrings,
    ...incomingMetadata,
    source_kind: CHAT_ATTACHMENT_UPLOAD_PURPOSE,
  };
}

class WorkspaceFileDeletedError extends Error {
  constructor(path: string) {
    super(`Workspace file ${path} was deleted while syncing`);
  }
}

class WorkspaceChatAttachmentReservedError extends Error {
  constructor(path: string) {
    super(`Workspace file ${path} is reserved by a pending chat attachment`);
  }
}

/** An ignored path is never owned, so absence from a scan never soft-deletes it. */
function isWorkspaceSyncOwnedPath(
  path: string,
  projectIgnore: WorkspaceIgnoreRules = NO_WORKSPACE_IGNORE_RULES,
): boolean {
  return shouldSyncWorkspaceFile({ path, size: 1, mimeType: "application/octet-stream" }, { projectIgnore }).ok;
}

function isAuthoritativeTombstone(existing: ExistingProjectFileRow | null): boolean {
  return Boolean(
    existing?.deleted_at &&
      readWorkspaceDeleteAuthority(existing.metadata) !== WORKSPACE_DELETE_AUTHORITY.workspaceScan,
  );
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function count(skipped: Record<string, number>, reason: string): Record<string, number> {
  skipped[reason] = (skipped[reason] ?? 0) + 1;
  return skipped;
}
