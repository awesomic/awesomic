/**
 * The one place the project Drive is wired for a worker process (L3 items 2–5, 7).
 *
 * Built at boot and bound to the worker's project VM leases. It owns the
 * single branch point "is this project on its Drive", configures the Files
 * write-through, and gives the turn path and the VM lifecycle the same three
 * steps every attach and every destroy use:
 * - prepare: the add-only bootstrap; when the open woke the VM, the preview
 *   relaunch and, when Files may lag, the background backlog refresh;
 * - refresh: the one-way mirror refresh, which publishes `project_file_ready`;
 * - before destroy: a last refresh under the exclusive lifecycle lock.
 */

import { randomUUID } from "node:crypto";
import { Drive } from "@vercel/sandbox";
import { DEV_SERVER_CONFIG_FILE } from "@/agent/dev-server-config.ts";
import { mimeFromPath } from "@/agent/mime-detect.ts";
import type { TurnTimingMarks } from "@/agent/turn-timing.ts";
import {
  shouldAutoPublishGeneratedArtifactSite,
  type WorkspaceSyncInput,
  type WorkspaceSyncResult,
} from "@/agent/workspace-sync.ts";
import { publishPreparedWorkspaceSites } from "@/agent/workspace-sync-publish.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  buildProjectComputerStatusEvent,
  buildProjectFileReadyEvent,
  type ProjectComputerStatus,
  type ProjectEventBus,
} from "@/events/project-event-bus.ts";
import {
  clearOwedDriveRows,
  createDriveMirrorFilesStore,
  DRIVE_MIRRORED_FILE_KINDS,
  inDriveMirrorProjection,
  listOlderVersionDigests,
  listOwedDriveRows,
  recordBootstrapSkippedRows,
} from "@/project-files/drive-mirror-files-store.ts";
import { fetchStoredFileIntoDrive, removeStaleStreamTemps } from "@/project-files/drive-stored-file-fetch.ts";
import { configureDriveWriteThrough, DRIVE_INLINE_WRITE_MAX_BYTES } from "@/project-files/drive-write-through.ts";
import { FOLDER_PATHS_CTE, FOLDER_PATHS_WITH_TRASHED_CTE } from "@/project-files/project-file-path.ts";
import type { ProjectVmLockPool } from "@/queue/project-vm-lifecycle-lock.ts";
import {
  type FilesMirrorRefreshResult,
  type FilesMirrorRow,
  type FilesMirrorScope,
  type FilesMirrorStore,
  isFilesMirrorCaughtUp,
  refreshFilesMirror,
} from "@/queue/turn-workspace-export.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import { ConflictError, WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import { isStorageObjectNotFoundError } from "@/workspace-rollout/storage-object-not-found.ts";
import type { VercelHandle } from "./backends/vercel.ts";
import { vercelCredentials } from "./backends/vercel-credentials.ts";
import {
  copyOwedFilesToDrive,
  createDriveBootstrapLock,
  createDriveBootstrapStoreWriteHold,
  DRIVE_BOOTSTRAP_PENDING,
  DRIVE_BOOTSTRAP_PENDING_MESSAGE,
  DRIVE_BOOTSTRAP_TIMEOUT_MS,
  type DriveBootstrapDeps,
  DriveBootstrapPendingError,
  ensureDriveBootstrapped,
  NO_OFF_DRIVE_CHANGES,
  type OffDriveChanges,
} from "./drive-mirror-bootstrap.ts";
import {
  HostTreeReseedIncompleteError,
  readHostReseedRecord,
  reseedHostTreeFromFiles,
  writeHostReseedRecord,
} from "./host-tree-reseed.ts";
import { PROJECT_DRIVE_LEASE_REASONS, type ProjectDriveLease } from "./project-drive-access.ts";
import { relaunchProjectPreviewOnWake } from "./project-preview-relaunch.ts";
import { createProjectVmDriveAccess, type ProjectVmDriveAccess } from "./project-vm-drive-access.ts";
import type { ProjectVmLeases } from "./project-vm-lease.ts";
import { configureProjectVmRetire, type ProjectVmRetire } from "./project-vm-reaper.ts";

const log = createLogger("project-drive-runtime");

/** A pre-destroy mirror refresh gives up after this long; the next wake refreshes instead. */
export const PRE_DESTROY_REFRESH_TIMEOUT_MS = 2 * 60_000;

/** A background backlog refresh stops after this long and lets the VM go; the refresh stays owed. */
export const BACKLOG_REFRESH_TIMEOUT_MS = 30 * 60_000;

/**
 * How long one "is this project on its Drive" answer serves every Files write
 * of the project. A runtime switch is rare and reconciles either way: the next
 * Drive turn takes Files back onto the Drive.
 */
export const PROJECT_ON_DRIVE_ANSWER_MS = 5_000;
/** Expired answers are swept once this many projects are remembered. */
const PROJECT_ON_DRIVE_ANSWERS_MAX = 1_000;

/** Bootstrap copies this many files at once; each copy is a few VM round trips. */
export const DRIVE_BOOTSTRAP_COPY_CONCURRENCY = 8;
/** Owed (big) files stream this many at once in the background, so one project never floods its link. */
export const DRIVE_OWED_COPY_CONCURRENCY = 2;

/** The chat a refresh is published as; a refresh with no chat names a fresh id no open chat matches. */
export interface MirrorPublisher {
  taskId: string;
  sessionId: string;
}

export interface ProjectDriveRuntimeOptions {
  pool: PgPool;
  /** The dedicated turn-lock pool: the bootstrap lock never pins a main-pool connection. */
  lockPool: ProjectVmLockPool;
  projectEvents: ProjectEventBus;
  /** Public origin of the sandbox broker the VM streams stored bytes from. */
  proxyOrigin: string;
  /** Where the project's turns run now (`selectRuntimeBackendKind`): Vercel, DigitalOcean or the host. */
  runtimeBackendKind: (projectId: string) => Promise<RuntimeBackendKind>;
  storage?: StorageDriver;
  /** Test seams; production uses the PostgreSQL store and the project VM access. */
  store?: FilesMirrorStore;
  createAccess?: (leases: ProjectVmLeases) => ProjectVmDriveAccess;
  deleteDriveByName?: DriveBootstrapDeps["deleteDriveByName"];
  /** Test seam; production uses `PRE_DESTROY_REFRESH_TIMEOUT_MS`. */
  preDestroyRefreshTimeoutMs?: number;
  /** Test seam; production uses `BACKLOG_REFRESH_TIMEOUT_MS`. */
  backlogRefreshTimeoutMs?: number;
  /** Test seam; production publishes through `autoPublishGeneratedArtifactSite`. */
  autoPublishGeneratedSite?: WorkspaceSyncInput["autoPublishGeneratedSite"];
  /** Test seam; production republishes a folder site through `autoPublishStudioSite`. */
  autoPublishFolderSite?: WorkspaceSyncInput["autoPublishFolderSite"];
}

async function deleteDriveByExactName(name: string): Promise<"deleted" | "absent"> {
  const credentials = vercelCredentials();
  const drives = await (await Drive.list({ ...credentials, namePrefix: name, sortBy: "name" })).toArray();
  const drive = drives.find((entry) => entry.name === name);
  if (!drive) return "absent";
  await drive.delete();
  return "deleted";
}

/**
 * The one rule for "this project's files live on its Drive": a project-mode
 * project whose turns run on Vercel. The turn path (which VM a turn takes) and
 * every Files writer decide with it.
 */
export function projectRunsOnDrive(input: { backend: RuntimeBackendKind; workspaceModelEnabled: boolean }): boolean {
  return input.backend === "vercel" && input.workspaceModelEnabled;
}

/**
 * What Files changed while the project ran off its Drive: live rows whose
 * current version was created after `left_drive_at`, and rows trashed after it.
 * A row's `updated_at` does not count: metadata-only jobs bump it. Paths resolve
 * through trashed folders too, because a trashed file's folder is often trashed with it.
 */
export async function readOffDriveChanges(pool: Pick<PgPool, "query">, projectId: string): Promise<OffDriveChanges> {
  const state = await pool.query<{
    left_drive_at: Date | null;
    files_mirror_incomplete: boolean;
    files_refresh_pending: boolean;
  }>(
    `SELECT left_drive_at, files_mirror_incomplete, files_refresh_pending
       FROM project_drive_state WHERE project_id = $1`,
    [projectId],
  );
  const leftAt = state.rows[0]?.left_drive_at ?? null;
  const mirrorIncomplete = state.rows[0]?.files_mirror_incomplete === true;
  const refreshPending = state.rows[0]?.files_refresh_pending === true;
  if (!leftAt) return { ...NO_OFF_DRIVE_CHANGES, mirrorIncomplete, refreshPending };
  const rows = await pool.query<{ path: string | null; live: boolean }>(
    `${FOLDER_PATHS_WITH_TRASHED_CTE}
     SELECT CASE WHEN pf.parent_folder_id IS NULL THEN pf.name ELSE fp.path || '/' || pf.name END AS path,
            pf.deleted_at IS NULL AS live
       FROM project_files pf
       LEFT JOIN folder_paths fp ON fp.id = pf.parent_folder_id
       LEFT JOIN project_file_versions v ON v.id = pf.current_version_id
      WHERE pf.project_id = $1 AND pf.upload_status = 'active'
        AND ((pf.deleted_at IS NULL AND v.created_at > $2) OR pf.deleted_at > $2)`,
    [projectId, leftAt],
  );
  const changedPaths = new Set<string>();
  const trashedPaths = new Set<string>();
  for (const row of rows.rows) {
    if (row.path) (row.live ? changedPaths : trashedPaths).add(row.path);
  }
  for (const path of changedPaths) trashedPaths.delete(path);
  return { changedPaths, trashedPaths, mirrorIncomplete, left: true, refreshPending };
}

/**
 * Paths whose Files rows are all trashed: no row of any kind is live there.
 * Paths resolve through trashed folders, like `readOffDriveChanges`.
 */
async function readTrashedOnlyPaths(pool: Pick<PgPool, "query">, projectId: string): Promise<Set<string>> {
  const rows = await pool.query<{ path: string | null; live: boolean }>(
    `${FOLDER_PATHS_WITH_TRASHED_CTE}
     SELECT CASE WHEN pf.parent_folder_id IS NULL THEN pf.name ELSE fp.path || '/' || pf.name END AS path,
            pf.deleted_at IS NULL AS live
       FROM project_files pf
       LEFT JOIN folder_paths fp ON fp.id = pf.parent_folder_id
      WHERE pf.project_id = $1 AND (pf.deleted_at IS NULL OR pf.upload_status = 'active')
        AND pf.private_chat_id IS NULL AND pf.kind = ANY($2::text[])`,
    // The same file kinds the live read lists (a link row has no host copy of its own).
    [projectId, [...DRIVE_MIRRORED_FILE_KINDS]],
  );
  // Files paths are unique without regard to case, so a live row in any case keeps the path.
  const live = new Set<string>();
  const trashed = new Set<string>();
  for (const row of rows.rows) {
    if (!row.path) continue;
    if (row.live) live.add(row.path.toLowerCase());
    else trashed.add(row.path);
  }
  return new Set([...trashed].filter((path) => !live.has(path.toLowerCase())));
}

/**
 * True when a stored version (current or older) of a live Files row of the
 * project holds these bytes: the proof a re-seed needs before it removes a host
 * file standing where Files now has a folder. A moved file's older version is
 * such a version. A trashed row's versions are no proof: an expired trash is
 * purged storage-first, so those bytes may already be going.
 */
async function isStoredInProjectFiles(
  pool: Pick<PgPool, "query">,
  projectId: string,
  sha256: string,
): Promise<boolean> {
  const result = await pool.query<{ stored_in_files: number }>(
    `SELECT 1 AS stored_in_files
       FROM project_file_versions v
       JOIN project_files pf ON pf.id = v.file_id
      WHERE pf.project_id = $1 AND pf.deleted_at IS NULL AND pf.upload_status = 'active'
        AND lower(v.checksum_sha256) = $2
      LIMIT 1`,
    [projectId, sha256.toLowerCase()],
  );
  return result.rows.length > 0;
}

/**
 * The App-tab refusal when the Files copy of the project settings cannot be read.
 * A stored version that is gone or corrupt does not heal by itself, so it says
 * what to do in Files. Deleting the file there (allowed off the project
 * computer) lets the next save start a new one.
 */
const PROJECT_SETTINGS_UNREADABLE_MESSAGE = `Studio could not load this project's latest settings (${DEV_SERVER_CONFIG_FILE}) from Files, so it did not save over them. If you no longer need the saved settings, delete ${DEV_SERVER_CONFIG_FILE} in Files and save again; otherwise contact support.`;

/**
 * When Files last changed `somic.runtime.json` at the project root: its live
 * row's current version, or a trash. Null when Files never held it.
 */
async function readConfigFilesChangedAt(pool: Pick<PgPool, "query">, projectId: string): Promise<Date | null> {
  const result = await pool.query<{ config_changed_at: Date | null }>(
    `SELECT GREATEST(MAX(v.created_at) FILTER (WHERE pf.deleted_at IS NULL), MAX(pf.deleted_at)) AS config_changed_at
       FROM project_files pf
       LEFT JOIN project_file_versions v ON v.id = pf.current_version_id
      WHERE pf.project_id = $1 AND pf.parent_folder_id IS NULL AND pf.name = $2 AND pf.kind = ANY($3::text[])`,
    [projectId, DEV_SERVER_CONFIG_FILE, [...DRIVE_MIRRORED_FILE_KINDS]],
  );
  return result.rows[0]?.config_changed_at ?? null;
}

export function createProjectDriveRuntime(options: ProjectDriveRuntimeOptions) {
  const storage = options.storage ?? getStorageDriver();
  const store = options.store ?? createDriveMirrorFilesStore(options.pool, storage);
  let access: ProjectVmDriveAccess | null = null;

  const requireAccess = (): ProjectVmDriveAccess => {
    if (!access) throw new Error("the project Drive runtime is not bound to the project VM leases");
    return access;
  };

  /**
   * While a project runs off its Drive, Files is its truth. Clearing the
   * bootstrapped id makes its next turn on the Drive reconcile Files onto it
   * (Files wins) before any mirror refresh can revert those edits.
   */
  async function markProjectOffDrive(projectId: string): Promise<void> {
    await options.pool.query(
      `UPDATE project_drive_state SET bootstrapped_drive_id = NULL, left_drive_at = now()
        WHERE project_id = $1 AND bootstrapped_drive_id IS NOT NULL`,
      [projectId],
    );
  }

  /**
   * Under the caller's whole-turn project-tree lease, before a host or
   * DigitalOcean turn seeds anything. The project leaves its Drive (Files is
   * its truth from now on). Drive turns never write the host project folder,
   * and the per-turn seed only adds missing files, so after a Drive period the
   * folder holds pre-Drive bytes: the first such turn re-seeds it from Files
   * and records the departure, so later turns never re-seed over their own
   * edits. A failed, stopped or incomplete re-seed (a path unreadable in
   * storage or blocked on the host) fails the turn and records nothing.
   */
  async function prepareCopyRuntimeTree(projectId: string, cwdPath: string, signal?: AbortSignal): Promise<void> {
    await markProjectOffDrive(projectId);
    const departedAt = await readOwedDeparture(projectId, cwdPath);
    if (!departedAt) return;
    const [rows, folderPaths, trashedPaths] = await Promise.all([
      store.listLiveRows(projectId, { kind: "project" }),
      listFolderPaths(projectId),
      readTrashedOnlyPaths(options.pool, projectId),
    ]);
    const { result, unresolvedPaths, unresolvedFileIds } = await reseedFromFiles(
      { projectId, cwdPath, departedAt, rows, folderPaths, trashedPaths },
      signal,
    );
    const detail = {
      project_id: projectId,
      written: result.written,
      removed: result.removed,
      conflicts: result.conflicts.length,
      unreadable: result.unreadable.length,
      kept_host_config: result.keptHostConfig,
      ignore_setting_unusable: result.ignoreSettingUnusable,
    };
    // Never record a departure the folder is not fully current for: the turn stops
    // and names the files. Nothing is recorded, so a later turn re-seeds again.
    if (unresolvedPaths.length > 0) {
      const error = new HostTreeReseedIncompleteError({
        unreadable: result.unreadable,
        conflicts: result.conflicts,
        fileIds: unresolvedFileIds,
      });
      log.warn("host project folder could not be fully re-seeded from Files; the turn stops", {
        ...detail,
        unresolved_file_ids: error.fileIds,
        // Conflicts on folders Files lists have no file id; their count is above.
      });
      throw error;
    }
    log.info("host project folder re-seeded from Files after the project left its Drive", detail);
    writeHostReseedRecord(cwdPath, { projectId, leftDriveAt: departedAt.toISOString() });
  }

  /**
   * Before an off-Drive App-tab save patches the host `somic.runtime.json`: while
   * the folder still owes a re-seed for this departure, the host copy may be the
   * pre-Drive one, so bring that one file up to date from Files first (a read of
   * Files; the save itself still goes to the host only). Records nothing: the
   * next turn re-seeds the whole folder and keeps the save.
   */
  async function prepareHostConfigForSave(projectId: string, cwdPath: string): Promise<void> {
    const departedAt = await readOwedDeparture(projectId, cwdPath);
    if (!departedAt) return;
    const [rows, trashedPaths] = await Promise.all([
      store.listLiveRows(projectId, { kind: "paths", paths: [DEV_SERVER_CONFIG_FILE] }),
      readTrashedOnlyPaths(options.pool, projectId),
    ]);
    const { unresolvedFileIds, unresolvedPaths } = await reseedFromFiles({
      projectId,
      cwdPath,
      departedAt,
      rows: rows.filter((row) => row.path === DEV_SERVER_CONFIG_FILE),
      folderPaths: [],
      trashedPaths: new Set([...trashedPaths].filter((path) => path === DEV_SERVER_CONFIG_FILE)),
    });
    if (unresolvedPaths.length > 0) {
      log.warn("project settings could not be read from Files; the App-tab save is refused", {
        project_id: projectId,
        unresolved_file_ids: unresolvedFileIds,
      });
      throw new ConflictError(PROJECT_SETTINGS_UNREADABLE_MESSAGE);
    }
  }

  /** The departure the host folder still owes a re-seed for; null when it owes none. */
  async function readOwedDeparture(projectId: string, cwdPath: string): Promise<Date | null> {
    const state = await options.pool.query<{ left_drive_at: Date | null }>(
      `SELECT left_drive_at FROM project_drive_state WHERE project_id = $1`,
      [projectId],
    );
    const departedAt = state.rows[0]?.left_drive_at ?? null;
    if (!departedAt || readHostReseedRecord(cwdPath, projectId)?.leftDriveAt === departedAt.toISOString()) return null;
    return departedAt;
  }

  async function reseedFromFiles(
    scope: {
      projectId: string;
      cwdPath: string;
      departedAt: Date;
      rows: FilesMirrorRow[];
      folderPaths: readonly string[];
      trashedPaths: ReadonlySet<string>;
    },
    signal?: AbortSignal,
  ) {
    const result = await reseedHostTreeFromFiles({
      projectId: scope.projectId,
      cwdPath: scope.cwdPath,
      leftDriveAt: scope.departedAt,
      configFilesChangedAt: await readConfigFilesChangedAt(options.pool, scope.projectId),
      rows: scope.rows,
      folderPaths: scope.folderPaths,
      trashedPaths: scope.trashedPaths,
      signal,
      openStoredBytes: async (row) => {
        const stored = await readStoredVersion(row);
        return stored ? ((await storage.getStream(stored.storage_path)) as ReadableStream<Uint8Array>) : null;
      },
      isMissingStoredBytes: isStorageObjectNotFoundError,
      isStoredInFiles: (sha256) => isStoredInProjectFiles(options.pool, scope.projectId, sha256),
    });
    const unresolvedPaths = [...result.unreadable, ...result.conflicts];
    const fileIdByPath = new Map(scope.rows.map((row) => [row.path, row.fileId]));
    // Conflicts are host paths; the Files rows they kept out are `blockedPaths`.
    const unresolvedFileIds = [...new Set([...result.unreadable, ...result.blockedPaths])].flatMap(
      (path) => fileIdByPath.get(path) ?? [],
    );
    return { result, unresolvedPaths, unresolvedFileIds };
  }

  async function listFolderPaths(projectId: string): Promise<string[]> {
    return (
      await options.pool.query<{ path: string }>(`${FOLDER_PATHS_CTE} SELECT path FROM folder_paths`, [projectId])
    ).rows.map((row) => row.path);
  }

  /** A live row's stored version; null when the row has none. */
  async function readStoredVersion(row: { fileId: string; versionId: string | null }) {
    const version = await options.pool.query<{ storage_path: string; size_bytes: string | number }>(
      `SELECT storage_path, size_bytes FROM project_file_versions WHERE id = $1 AND file_id = $2`,
      [row.versionId, row.fileId],
    );
    return version.rows[0] ?? null;
  }

  /**
   * A burst of Files writes asks once: every caller shares one in-flight answer
   * per project, kept for `PROJECT_ON_DRIVE_ANSWER_MS`. A failed answer is not kept.
   */
  const onDriveAnswers = new Map<string, { at: number; answer: Promise<boolean> }>();
  function isProjectOnDrive(projectId: string): Promise<boolean> {
    const now = Date.now();
    const kept = onDriveAnswers.get(projectId);
    if (kept && now - kept.at < PROJECT_ON_DRIVE_ANSWER_MS) return kept.answer;
    if (onDriveAnswers.size >= PROJECT_ON_DRIVE_ANSWERS_MAX) {
      for (const [id, entry] of onDriveAnswers) {
        if (now - entry.at >= PROJECT_ON_DRIVE_ANSWER_MS) onDriveAnswers.delete(id);
      }
    }
    const answer = readProjectOnDrive(projectId);
    onDriveAnswers.set(projectId, { at: now, answer });
    answer.catch(() => {
      if (onDriveAnswers.get(projectId)?.answer === answer) onDriveAnswers.delete(projectId);
    });
    return answer;
  }

  async function readProjectOnDrive(projectId: string): Promise<boolean> {
    const project = await options.pool.query<{ workspace_model_enabled: boolean }>(
      `SELECT workspace_model_enabled FROM projects WHERE id = $1 AND status = 'active'`,
      [projectId],
    );
    const backend = await options.runtimeBackendKind(projectId);
    const workspaceModelEnabled = project.rows[0]?.workspace_model_enabled === true;
    // Only the Vercel lane uses the Drive. Runner targets stay off it even while unavailable; archive keeps it.
    if (workspaceModelEnabled && backend !== "vercel") await markProjectOffDrive(projectId);
    return projectRunsOnDrive({ backend, workspaceModelEnabled });
  }

  async function retainsProjectDriveAuthority(projectId: string): Promise<boolean> {
    const project = await options.pool.query<{ workspace_model_enabled: boolean }>(
      `SELECT workspace_model_enabled FROM projects WHERE id = $1`,
      [projectId],
    );
    const backend = await options.runtimeBackendKind(projectId);
    return projectRunsOnDrive({
      backend,
      workspaceModelEnabled: project.rows[0]?.workspace_model_enabled === true,
    });
  }

  async function copyStoredRow(
    lease: ProjectDriveLease,
    row: { fileId: string; versionId: string | null; path: string },
    replace: boolean,
    signal: AbortSignal,
  ) {
    const stored = await readStoredVersion(row);
    // A row with no stored version has no bytes to copy; the mirror leaves it alone.
    if (!stored) return "exists" as const;
    const sizeBytes = Number(stored.size_bytes);
    if (sizeBytes <= DRIVE_INLINE_WRITE_MAX_BYTES) {
      const bytes = new Uint8Array(await new Response(await storage.getStream(stored.storage_path)).arrayBuffer());
      return lease.writeFile(row.path, bytes, { exclusive: !replace });
    }
    return fetchStoredFileIntoDrive(
      lease,
      { fileId: row.fileId, storageKey: stored.storage_path, sizeBytes, path: row.path, exclusive: !replace, signal },
      options.proxyOrigin,
    );
  }

  const bootstrapDeps = (): DriveBootstrapDeps => ({
    access: requireAccess(),
    listFilesRows: (projectId) => store.listLiveRows(projectId, { kind: "project" }),
    listFolderPaths,
    readOffDriveChanges: (projectId) => readOffDriveChanges(options.pool, projectId),
    // The owed mark is a Files row write: it needs the projection admission like every mirror write.
    recordOwedRows: (projectId, rows) =>
      inDriveMirrorProjection(options.pool, (client) => recordBootstrapSkippedRows(client, projectId, rows)),
    streamToDrive: ({ lease, row, replace, signal }) => copyStoredRow(lease, row, replace === true, signal),
    copyConcurrency: DRIVE_BOOTSTRAP_COPY_CONCURRENCY,
    withLock: createDriveBootstrapLock(options.lockPool),
    deleteDriveByName: options.deleteDriveByName ?? deleteDriveByExactName,
  });

  /**
   * `files_mirror_incomplete` for the Files page note: a capped scan, or a path
   * still in conflict after its retries, sets it; only a caught-up
   * whole-project refresh clears it (a caught-up path refresh says nothing
   * about the rest of the project).
   */
  async function recordMirrorCompleteness(
    projectId: string,
    scope: FilesMirrorScope,
    result: FilesMirrorRefreshResult,
  ): Promise<void> {
    const caughtUp = isFilesMirrorCaughtUp(result);
    if (result.status !== "refreshed" || (caughtUp && scope.kind !== "project")) return;
    await writeMirrorIncomplete(projectId, !caughtUp);
  }

  async function writeMirrorIncomplete(projectId: string, incomplete: boolean): Promise<void> {
    await options.pool
      .query(
        `INSERT INTO project_drive_state (project_id, files_mirror_incomplete) VALUES ($1, $2)
         ON CONFLICT (project_id) DO UPDATE SET files_mirror_incomplete = EXCLUDED.files_mirror_incomplete`,
        [projectId, incomplete],
      )
      .catch((error) =>
        log.warn("files mirror completeness was not recorded", { project_id: projectId, error: String(error) }),
      );
  }

  async function refresh(
    lease: ProjectDriveLease,
    scope: FilesMirrorScope,
    publisher?: MirrorPublisher,
    signal?: AbortSignal,
    assertHeld?: () => void,
  ): Promise<FilesMirrorRefreshResult> {
    const result = await refreshMirror(lease, scope, publisher, signal, assertHeld);
    if (result.skippedPaths.length > 0) {
      log.warn("Drive files Files cannot hold (a case twin of a kept file, or an unsafe name) were not mirrored", {
        project_id: lease.projectId,
        skipped_paths: result.skippedPaths.slice(0, 20),
      });
    }
    assertHeld?.();
    await recordMirrorCompleteness(lease.projectId, scope, result);
    return result;
  }

  async function refreshMirror(
    lease: ProjectDriveLease,
    scope: FilesMirrorScope,
    publisher?: MirrorPublisher,
    signal?: AbortSignal,
    assertHeld?: () => void,
  ): Promise<FilesMirrorRefreshResult> {
    return refreshFilesMirror({
      lease,
      access: requireAccess(),
      store,
      scope,
      signal,
      assertWritable: async () => {
        assertHeld?.();
        const projectOnDrive = await retainsProjectDriveAuthority(lease.projectId);
        assertHeld?.();
        if (!projectOnDrive) {
          throw new Error("Drive mirror authority changed before Files mutation");
        }
      },
      publishChanged: async (paths) => {
        const event = buildProjectFileReadyEvent({
          taskId: publisher?.taskId ?? randomUUID(),
          sessionId: publisher?.sessionId ?? randomUUID(),
          paths,
        });
        if (event) await options.projectEvents.publish(lease.projectId, event);
      },
    });
  }

  /**
   * The generated-site auto-publish of a Drive turn, the save path's rule on
   * the paths its mirror refresh wrote or trashed: a folder site whose folder
   * the turn changed republishes whole, else a root `.html` or any
   * `index.html` publishes the project's one site from its Files row.
   */
  async function publishTurnSites(
    sync: WorkspaceSyncResult,
    turn: MirrorPublisher & { timingMarks?: TurnTimingMarks },
  ): Promise<WorkspaceSyncResult> {
    const projectId = sync.projectId;
    if (!projectId || sync.syncedPaths.length + sync.deletedPaths.length === 0) return sync;
    const paths = sync.syncedPaths.filter((path) => shouldAutoPublishGeneratedArtifactSite(path, mimeFromPath(path)));
    let rows: Awaited<ReturnType<typeof store.listLiveRows>>;
    let task: { rows: Array<{ team_id: string | null; created_by: string | null }> };
    try {
      [rows, task] = await Promise.all([
        paths.length > 0 ? store.listLiveRows(projectId, { kind: "paths", paths }) : [],
        options.pool.query<{ team_id: string | null; created_by: string | null }>(
          `SELECT team_id, created_by FROM tasks WHERE id = $1`,
          [turn.taskId],
        ),
      ]);
    } catch (error) {
      // The mirror already holds the turn's files; a failed read here fails
      // only this publish, reported like one, never the turn's settlement.
      const message = error instanceof Error ? error.message : String(error);
      log.warn("Drive turn site auto-publish could not read its inputs", { project_id: projectId, error: message });
      return {
        ...sync,
        autoPublishFailures: [
          ...(sync.autoPublishFailures ?? []),
          { path: (sync.syncedPaths[0] ?? sync.deletedPaths[0]) as string, message },
        ],
      };
    }
    const teamId = task.rows[0]?.team_id;
    if (!teamId) return sync;
    const fileIds = new Map(rows.map((row) => [row.path, row.fileId]));
    const candidates = paths.flatMap((path) => {
      const sourceFileId = fileIds.get(path);
      return sourceFileId ? [{ path, sourceFileId }] : [];
    });
    return publishPreparedWorkspaceSites(
      options.pool,
      {
        taskId: turn.taskId,
        sessionId: turn.sessionId,
        storage,
        timingMarks: turn.timingMarks,
        autoPublishGeneratedSite: options.autoPublishGeneratedSite,
        autoPublishFolderSite: options.autoPublishFolderSite,
      },
      sync,
      { teamId, projectId, userId: task.rows[0]?.created_by ?? null, candidates },
    );
  }

  /** Whether Files may lag the Drive; unreadable counts as yes, so a wake refreshes rather than misses. */
  async function readRefreshPending(projectId: string): Promise<boolean> {
    try {
      const result = await options.pool.query<{ files_refresh_pending: boolean }>(
        `SELECT files_refresh_pending FROM project_drive_state WHERE project_id = $1`,
        [projectId],
      );
      return result.rows[0]?.files_refresh_pending === true;
    } catch (error) {
      log.warn("files refresh flag unreadable; refreshing on wake", { project_id: projectId, error: String(error) });
      return true;
    }
  }

  async function writeRefreshPending(projectId: string, pending: boolean): Promise<void> {
    await options.pool
      .query(
        `INSERT INTO project_drive_state (project_id, files_refresh_pending) VALUES ($1, $2)
         ON CONFLICT (project_id) DO UPDATE SET files_refresh_pending = EXCLUDED.files_refresh_pending`,
        [projectId, pending],
      )
      .catch((error) =>
        log.warn("files refresh flag was not written", { project_id: projectId, pending, error: String(error) }),
      );
  }

  /**
   * The one owner of a project's mirror backlog (a pre-destroy refresh that did
   * not complete, a return reconcile): a whole-project refresh on a lease of its
   * own, in the background, one per project at a time, stopped after
   * `BACKLOG_REFRESH_TIMEOUT_MS`. No turn waits for it: each turn mirrors only
   * what it changed (its Drive baseline), so a 50k-file backlog never holds a
   * chat. It attaches only to a running VM. A failure or a stop marks Files
   * behind and leaves `files_refresh_pending` set, so the pre-destroy refresh
   * or the next wake owes it again.
   *
   * The same owner copies the files owed to the Drive (the bootstrap's big
   * uploads, copies that failed) alongside, each with its own size-based
   * budget. A file that does not land stays owed and the next attach retries it.
   * The owed files are listed once, as a run starts: an ask that arrives while
   * one runs (another chat's attach, after its attachment was recorded owed)
   * gets one more owed pass when that run ends, not only at the next attach.
   * An ask for a whole-project refresh meanwhile gets one more refresh too: the
   * running one may have read the ignore setting before a turn end added to it,
   * or listed the Drive before another chat's writes.
   */
  const backgroundCatchUps = new Map<string, Promise<void>>();
  /** Per project, an ask that arrived during a run; true when it wanted the whole project refreshed. */
  const pendingCatchUps = new Map<string, boolean>();
  function catchUpInBackground(projectId: string, publisher: MirrorPublisher, refreshFiles: boolean): void {
    if (backgroundCatchUps.has(projectId)) {
      pendingCatchUps.set(projectId, pendingCatchUps.get(projectId) === true || refreshFiles);
      return;
    }
    const run = (async () => {
      const owed = await listOwedDriveRows(options.pool, projectId).catch((error) => {
        log.warn("owed drive files unreadable; the next attach checks again", {
          project_id: projectId,
          error: String(error),
        });
        return [];
      });
      if (owed.length === 0 && !refreshFiles) return;
      const signal = AbortSignal.timeout(options.backlogRefreshTimeoutMs ?? BACKLOG_REFRESH_TIMEOUT_MS);
      const lease = await requireAccess().open({
        projectId,
        reason: PROJECT_DRIVE_LEASE_REASONS.MirrorRefresh,
        ifAwake: true,
      });
      try {
        const [refreshed] = await Promise.allSettled([
          refreshFiles ? refresh(lease, { kind: "project" }, publisher, signal) : null,
          copyOwedFilesToDrive(lease, owed, {
            streamToDrive: ({ lease: held, row, signal: copySignal }) => copyStoredRow(held, row, false, copySignal),
            clearOwedRows: (id, rows) =>
              inDriveMirrorProjection(options.pool, (client) => clearOwedDriveRows(client, id, rows)),
            olderVersionDigests: (_id, row) => listOlderVersionDigests(options.pool, row.fileId, row.versionId),
            copyConcurrency: DRIVE_OWED_COPY_CONCURRENCY,
            // The same cap as the backlog refresh: a stuck copy never keeps the VM awake.
            signal,
          }).catch((error) =>
            log.warn("owed drive files did not copy; they stay owed", { project_id: projectId, error: String(error) }),
          ),
        ]);
        if (refreshed.status === "rejected") throw refreshed.reason;
      } finally {
        await lease.release();
      }
    })()
      .catch(async (error) => {
        log.warn("background drive catch-up did not finish; it stays owed", {
          project_id: projectId,
          error: error instanceof Error ? error.message : String(error),
        });
        if (refreshFiles) await writeMirrorIncomplete(projectId, true);
      })
      .finally(() => {
        backgroundCatchUps.delete(projectId);
        // One more run for the asks that arrived meanwhile, coalesced: owed files, plus the refresh if one asked.
        const pending = pendingCatchUps.get(projectId);
        if (pending === undefined) return;
        pendingCatchUps.delete(projectId);
        catchUpInBackground(projectId, publisher, pending);
      });
    backgroundCatchUps.set(projectId, run);
  }

  /**
   * Every turn attach: bootstrap first. A woken VM gets its preview back, and
   * the background backlog refresh starts only when the last pre-destroy
   * refresh did not complete (it failed, or a crash skipped it); files owed to
   * the Drive are copied in the background at every attach. Then the turn
   * marks Files as possibly behind until the next complete pre-destroy refresh.
   */
  async function prepareTurn(lease: ProjectDriveLease, publisher: MirrorPublisher): Promise<void> {
    const outcome = await ensureDriveBootstrapped({ lease, deps: bootstrapDeps(), waitMs: DRIVE_BOOTSTRAP_TIMEOUT_MS });
    // The preview comes back alongside the turn: never awaited, and it never throws.
    if (lease.woke) void relaunchProjectPreviewOnWake(lease);
    // Stream temps a dead worker left behind; in the background, retried at the next attach.
    void removeStaleStreamTemps(lease).catch((error) =>
      log.warn("stale stream temps were not removed", { project_id: lease.projectId, error: String(error) }),
    );
    // After a return reconcile too: it kept every Drive file Files did not change
    // off the Drive (a build's output, untouched agent files). The Drive is the
    // truth and the turn works on it, so the turn never waits for the backlog.
    // Files owed to the Drive are checked at every attach, so a failed copy is retried.
    const refreshFiles = (lease.woke || outcome === "bootstrapped") && (await readRefreshPending(lease.projectId));
    catchUpInBackground(lease.projectId, publisher, refreshFiles);
    await writeRefreshPending(lease.projectId, true);
  }

  /**
   * A Files write never starts the bootstrap (that belongs to a turn). Before
   * it, the write goes to the store under the shared bootstrap lock; while a
   * bootstrap runs it waits briefly, then fails with the clean 503.
   */
  const storeWriteHold = createDriveBootstrapStoreWriteHold(options.lockPool);
  async function holdStoreWrite(projectId: string): Promise<AsyncDisposable> {
    try {
      return await storeWriteHold(projectId);
    } catch (error) {
      if (error instanceof DriveBootstrapPendingError) {
        throw new WorkerError(DRIVE_BOOTSTRAP_PENDING_MESSAGE, DRIVE_BOOTSTRAP_PENDING, 503);
      }
      throw error;
    }
  }

  /**
   * Called by the lease, the reaper and archive under the exclusive lifecycle
   * lock. It gives up after a bounded time so a hung VM never holds a sleep or a
   * drain; a failure or a timeout leaves `files_refresh_pending` set, so the
   * next wake refreshes instead.
   */
  async function refreshForMove(
    projectId: string,
    handle: VercelHandle,
    assertHeld: () => void = () => undefined,
  ): Promise<FilesMirrorRefreshResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // On a timeout the refresh itself stops too, between batches, instead of
    // running on against a VM that is about to be destroyed.
    const stop = new AbortController();
    try {
      const lease = await requireAccess().leaseForHeldVm(projectId, handle);
      assertHeld();
      const result = await Promise.race([
        refresh(lease, { kind: "project" }, undefined, stop.signal, assertHeld),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error("the pre-destroy mirror refresh timed out");
            stop.abort(error);
            reject(error);
          }, options.preDestroyRefreshTimeoutMs ?? PRE_DESTROY_REFRESH_TIMEOUT_MS);
        }),
      ]);
      // Under the exclusive lock no turn runs: a caught-up refresh leaves Files equal to the Drive.
      if (result.status === "refreshed" && isFilesMirrorCaughtUp(result)) {
        assertHeld();
        await writeRefreshPending(projectId, false);
      }
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  async function refreshBeforeDestroy(projectId: string, handle: VercelHandle): Promise<void> {
    try {
      await refreshForMove(projectId, handle);
    } catch (error) {
      log.warn("mirror refresh before destroy failed; the next wake refreshes", {
        project_id: projectId,
        error: error instanceof Error ? error.message : String(error),
      });
      // The Files page says Files may be behind until a complete refresh clears it (never throws).
      await writeMirrorIncomplete(projectId, true);
    }
  }

  return {
    isProjectOnDrive,
    prepareCopyRuntimeTree,
    prepareHostConfigForSave,
    /** `project_computer_status` for the project's open pages; best effort. */
    publishComputerStatus(projectId: string, status: ProjectComputerStatus): void {
      void options.projectEvents
        .publish(projectId, buildProjectComputerStatusEvent(status))
        .catch((error) =>
          log.warn("project computer status publish failed", { project_id: projectId, error: String(error) }),
        );
    },
    /** Bind to the worker's project VM leases and route every Files writer through the Drive. */
    bind(leases: ProjectVmLeases): void {
      access = (options.createAccess ?? ((bound) => createProjectVmDriveAccess({ leases: bound, db: options.pool })))(
        leases,
      );
      leases.bindNonTurnWriteAdmission?.(async (projectId: string) => {
        if (!(await readProjectOnDrive(projectId))) {
          throw new Error("Drive write authority changed before VM admission");
        }
      });
      // Explicit parameter types: the open-source export compiles this file against generated stubs.
      const retire: ProjectVmRetire = (projectId, sessionId, move) => leases.retire(projectId, sessionId, move);
      configureProjectVmRetire(retire);
      configureDriveWriteThrough({
        access,
        isProjectOnDrive,
        prepareHostConfigForSave,
        holdStoreWrite,
        refreshMirror: async ({ lease, paths }) => {
          try {
            return await refresh(lease, { kind: "paths", paths });
          } catch (error) {
            // A Files write already changed the Drive: say Files is behind, and
            // keep the whole-project refresh owed so the next wake catches it up.
            // Both writers log their own failure and never throw.
            await Promise.all([
              writeMirrorIncomplete(lease.projectId, true),
              writeRefreshPending(lease.projectId, true),
            ]);
            throw error;
          }
        },
        // A Files write has no chat, so the hint carries fresh ids no open chat matches.
        publishChanged: async (projectId, paths) => {
          const event = buildProjectFileReadyEvent({ taskId: randomUUID(), sessionId: randomUUID(), paths });
          if (event) await options.projectEvents.publish(projectId, event);
        },
        proxyOrigin: options.proxyOrigin,
      });
    },
    /** The turn's own lease on the VM it is attached to; `woke` when this turn's acquire created the VM. */
    async openTurnLease(projectId: string, woke: boolean): Promise<ProjectDriveLease> {
      const lease = await requireAccess().open({ projectId, reason: "turn" });
      return woke ? { ...lease, woke: true } : lease;
    },
    prepareTurn,
    /** A lease of its own for a mirror refresh with no turn attached (settlement recovery). */
    openMirrorLease: (projectId: string) =>
      requireAccess().open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.MirrorRefresh }),
    refreshProject: (lease: ProjectDriveLease, publisher?: MirrorPublisher) =>
      refresh(lease, { kind: "project" }, publisher),
    /**
     * Hand files another writer changed during a turn, or a project a turn end
     * just added ignore entries to, to the one background owner (single-flight,
     * bounded); never awaited. An ask while one runs gets one more coalesced
     * whole-project run when it ends.
     */
    refreshProjectInBackground: (projectId: string, publisher: MirrorPublisher) =>
      catchUpInBackground(projectId, publisher, true),
    /** Refresh only these paths (and what is under them); the turn end's refresh. */
    refreshPaths: (lease: ProjectDriveLease, paths: readonly string[], publisher?: MirrorPublisher) =>
      refresh(lease, { kind: "paths", paths }, publisher),
    publishTurnSites,
    /** A turn's capped Drive listing: Files may be missing files (`files_mirror_incomplete`); never throws. */
    markFilesMirrorIncomplete: (projectId: string) => writeMirrorIncomplete(projectId, true),
    /** Live Files rows of the whole project, or under the given paths. */
    listLiveRows: (projectId: string, paths?: readonly string[]) =>
      store.listLiveRows(projectId, paths ? { kind: "paths", paths } : { kind: "project" }),
    listVersionChecksums: (projectId: string, fileIds: readonly string[]) =>
      store.listVersionChecksums(projectId, fileIds),
    /** A missing VM is safe to move only when no failed/unfinished refresh is owed. */
    isRefreshPending: readRefreshPending,
    /** Strict migration seam: return the already-computed refresh result and surface failures. */
    refreshForMove,
    refreshBeforeDestroy,
  };
}

export type ProjectDriveRuntime = ReturnType<typeof createProjectDriveRuntime>;
