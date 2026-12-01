/**
 * The one boundary every Files writer calls (L3 item 5).
 *
 * On a project that runs on its shared project VM the Drive is the single
 * source of truth, so a Files write lands there first: the writer opens a
 * `files_write` lease, applies its change on the Drive, keeps its existing
 * store write, and on dispose the mirror is refreshed for the touched paths and
 * the lease released. Every other project (projectless, task-mode, host,
 * DigitalOcean) gets `drive: null` and keeps writing straight to the store, as
 * does a project its first turn has not bootstrapped yet (Files is its truth).
 *
 *   await using filesWrite = await openFilesWrite(projectId);
 *   await filesWrite.drive?.apply([{ kind: "write", path, bytes }]);
 *   ...the writer's existing store write...
 *
 * Last writer wins: replaced Drive bytes are not saved first.
 */

import { randomUUID } from "node:crypto";
import { matchesWorkspaceIgnoreRules } from "@/agent/workspace-ignore-rules.ts";
import { fileNameCandidates, MAX_FILE_NAME_LENGTH } from "@/api/routes/files-helpers.ts";
import { isPoolAcquireTimeout, type PgPool } from "@/db/pool.ts";
import {
  type ProjectFilePathRow,
  resolveProjectFilePaths,
  resolveProjectFolderPath,
} from "@/project-files/project-file-path.ts";
import { type FilesMirrorRefreshResult, isFilesMirrorCaughtUp, probeDrivePath } from "@/queue/turn-workspace-export.ts";
import { DRIVE_BOOTSTRAP_PENDING } from "@/sandbox/drive-mirror-bootstrap.ts";
import { loadDriveIgnoreRules } from "@/sandbox/drive-runtime-config.ts";
import {
  DrainInProgressError,
  DriveBusyError,
  PathRefusedError,
  PROJECT_DRIVE_ERROR_CODES,
  PROJECT_DRIVE_FILES_SLOT_WAIT_MS,
  PROJECT_DRIVE_LEASE_REASONS,
  PROJECT_DRIVE_READ_SLOT_WAIT_MS,
  type ProjectDriveAccess,
  type ProjectDriveLease,
  parseProjectDrivePath,
  VmUnavailableError,
} from "@/sandbox/project-drive-access.ts";
import { WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { isSafePathSegment } from "@/workspace-rollout/workspace-project-files-projection.ts";
import {
  DRIVE_MIRRORED_FILE_KINDS,
  lockProjectFilePaths,
  MIRROR_NOT_ON_DRIVE_VERSION_METADATA_KEY,
} from "./drive-mirror-files-store.ts";
import {
  type DriveStoredFile,
  driveStreamTempPath,
  driveWriteTempPath,
  fetchStoredFileIntoDrive,
  streamStoredFileToDriveTemp,
} from "./drive-stored-file-fetch.ts";

const log = createLogger("drive-write-through");

/**
 * The copy for `DrainInProgressError`, which two things raise: a draining VM,
 * and a lock pool with no free connection (`project-vm-lease.ts`), which is
 * no restart at all. The type and its code stay one requeue signal (a turn's
 * attachment copy defers on the code), so the copy names neither cause.
 */
export const PROJECT_COMPUTER_BUSY_MESSAGE = "This project's computer is busy. Try again in a minute.";
export const PROJECT_COMPUTER_UNAVAILABLE_MESSAGE = "This project's computer could not start. Try again in a minute.";
export const PROJECT_FILES_BUSY_MESSAGE = "This project is busy saving files. Try again in a moment.";
/** Larger bytes must be stored first and streamed into the VM (`write_stored`, L3 item 6). */
export const DRIVE_INLINE_WRITE_MAX_BYTES = 8 * 1024 * 1024;
/** The restore conflict code the Files routes already return (`files-mutation-handlers.ts`). */
export const DRIVE_PATH_EXISTS_CODE = "existing_workspace_path";
export const DRIVE_SOURCE_GONE_MESSAGE =
  "This file or folder was removed from the project. Refresh Files to see the current files.";

export type DriveFilesChange =
  /** Small bytes in memory, up to `DRIVE_INLINE_WRITE_MAX_BYTES`. `exclusive` refuses an existing path. */
  | { kind: "write"; path: string; bytes: Uint8Array; exclusive?: boolean }
  /** Bytes still in storage, streamed into the VM, never buffered by the worker (L3 item 6). */
  | ({ kind: "write_stored"; path: string; exclusive?: boolean } & DriveStoredFile)
  | { kind: "make_directory"; path: string }
  /** A file or a whole folder. Never replaces: an existing target is a 409 (`DrivePathExistsError`). */
  | { kind: "rename"; from: string; to: string }
  /**
   * The trashed rows' paths, each removed by exact path. With `folder`, every
   * folder left empty at or under it is removed too, deepest first. Paths the
   * project ignores are store-only and never touch the Drive.
   */
  | { kind: "delete"; paths: readonly string[]; folder?: string };

/**
 * Per-path mirror refresh (L3 item 2); supplied by the mirror-refresh layer.
 * Production reports its verdict; a caller that needs one treats none as an
 * incomplete copy.
 */
export type ProjectDriveMirrorRefresh = (input: {
  lease: ProjectDriveLease;
  paths: readonly string[];
}) => Promise<FilesMirrorRefreshResult | void>;

/** What the integrator wires once at boot. Until then every project writes to the store. */
export interface DriveWriteThroughDeps {
  access: ProjectDriveAccess;
  /** The single branch point: true only for a project on its shared project VM. */
  isProjectOnDrive: (projectId: string) => Promise<boolean>;
  /**
   * Before the project's first bootstrap Files is still its truth, so a write
   * goes to the store while it holds the bootstrap lock shared: a bootstrap
   * (exclusive) starts only after the write commits and then copies it. Waits
   * while a bootstrap runs, then throws a clean 503. A Files write never runs
   * the bootstrap itself.
   */
  holdStoreWrite: (projectId: string) => Promise<AsyncDisposable>;
  refreshMirror: ProjectDriveMirrorRefresh;
  /**
   * Live-refresh hint (`project_file_ready`) with every path a Files write
   * touched on the Drive. The mirror refresh only announces rows it changed,
   * and a Files write already changed its own row, so without this an open
   * Files page never hears about a teammate's rename, move, delete or upload.
   */
  publishChanged?: (projectId: string, paths: readonly string[]) => Promise<void>;
  /** Public origin of the sandbox broker the VM streams stored bytes from (L3 item 6). */
  proxyOrigin: string;
  /**
   * Off the Drive, before an App-tab save patches the host `somic.runtime.json`:
   * bring that file up to date from Files while the folder still owes a re-seed.
   */
  prepareHostConfigForSave?: (projectId: string, cwdPath: string) => Promise<void>;
}

let configured: DriveWriteThroughDeps | null = null;

export function configureDriveWriteThrough(deps: DriveWriteThroughDeps | null): void {
  configured = deps;
}

/** See `DriveWriteThroughDeps.prepareHostConfigForSave`; a no-op before the runtime is wired. */
export async function prepareHostConfigForOffDriveSave(projectId: string, cwdPath: string): Promise<void> {
  await configured?.prepareHostConfigForSave?.(projectId, cwdPath);
}

export class DrivePathExistsError extends WorkerError {
  constructor(readonly path: string) {
    super("A file already exists at that path in the project", DRIVE_PATH_EXISTS_CODE, 409);
    this.name = "DrivePathExistsError";
  }
}

/**
 * A rename whose source is gone from the Drive while Files still lists rows the
 * mirror expects there: someone deleted it on the Drive. The rename is refused
 * and the dispose refresh trashes those rows, as the mirror would anyway.
 */
export class DriveSourceGoneError extends WorkerError {
  constructor(readonly path: string) {
    super(DRIVE_SOURCE_GONE_MESSAGE, "NOT_FOUND", 404);
    this.name = "DriveSourceGoneError";
  }
}

export interface FilesDriveWrite extends AsyncDisposable {
  readonly lease: ProjectDriveLease;
  apply(changes: readonly DriveFilesChange[]): Promise<void>;
  /** One rename that reports a missing source or a taken target instead of failing (agent move mirror). */
  renameReporting(from: string, to: string): Promise<"renamed" | "absent" | "exists">;
  /**
   * Rename on the Drive first (never replacing), then run the durable update;
   * when the update fails the Drive is renamed back, so Files and the Drive agree.
   * A source missing on the Drive is renamed in Files only when none of
   * `expectedOnDrive()` (`listDriveExpectedPaths`) is outside the ignore
   * setting: an owed file then lands at its new path. Otherwise the source was
   * deleted on the Drive and the rename throws `DriveSourceGoneError`.
   */
  renameThen<T>(
    from: string,
    to: string,
    commit: () => Promise<T>,
    expectedOnDrive: () => Promise<readonly string[]>,
  ): Promise<T>;
  /**
   * Stream stored bytes into a hidden temp file on the Drive and return its
   * path. Run it before a transaction opens, so no row lock or pool connection
   * is held while the bytes move; `placeStaged` makes it visible afterwards.
   */
  stageStored(file: DriveStoredFile & { path: string }): Promise<string>;
  /**
   * `stageStored` for bytes the worker holds: up to `DRIVE_INLINE_WRITE_MAX_BYTES`
   * written inline, larger ones put under a short-lived staging key of the
   * project and streamed. Run it before a transaction opens.
   */
  stageBytes(file: { path: string; bytes: Uint8Array; teamId: string; storage: StorageDriver }): Promise<string>;
  /**
   * Rename a staged temp file to `path`, never replacing unless `replace`. The
   * temp is gone afterwards either way. An `"exists"` path is still refreshed:
   * the Drive file already there is what Files must show.
   */
  placeStaged(temp: string, path: string, options?: { replace?: boolean }): Promise<"renamed" | "exists" | "absent">;
  /**
   * `placeStaged` with replace, landing only over a Drive file holding exactly
   * the bytes with this sha256, else `"changed"`; a path the project's ignore
   * setting keeps off the Drive is placed as-is. The temp is gone either way,
   * and a refused path is refreshed too, so Files catches up with the Drive.
   */
  placeStagedIfUnchanged(temp: string, path: string, sha256: string): Promise<"renamed" | "absent" | "changed">;
  /**
   * Stream stored bytes onto the Drive under the first free name in `folder`
   * (null: the root), never replacing: a name Files never lists (an agent's
   * Drive-only file) is skipped for the next one, as are the `taken` names.
   * Returns the name used. For importers (chat attachment, Figma, URL crawl).
   */
  writeStoredUnderFreeName(file: DriveStoredFile, target: DriveFreeNameTarget): Promise<string>;
  /**
   * The first `name (n).ext` free both among `taken` (the folder's Files names,
   * ignoring case) and on the Drive, one Drive path probed per name; null when
   * a probe cannot tell or every name is taken. Places nothing: a Files upload
   * commits its row under this name first and only then lands its bytes there
   * (`placeStaged`), so a Drive file at that name is the row's by who claimed
   * it, never by matching bytes.
   */
  freeName(target: DriveFreeNameTarget): Promise<string | null>;
}

interface DriveFreeNameTarget {
  folder: string | null;
  name: string;
  taken: Iterable<string>;
}

/** A Drive that keeps refusing names past this many is not an ordinary collision. */
const FREE_NAME_ATTEMPTS = 20;
/** Random names a kept concurrent write tries once every `name (n).ext` is taken. */
const KEPT_WRITE_UNIQUE_NAME_TRIES = 5;

/** `index.html` → `index (tag).html`: the Files naming for a second copy, with a tag nothing else uses, kept within `MAX_FILE_NAME_LENGTH` characters. */
export function withNameTag(name: string, tag: string): string {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot) : "";
  const suffix = ` (${tag})`;
  const stem = (dot > 0 ? name.slice(0, dot) : name).slice(
    0,
    Math.max(1, MAX_FILE_NAME_LENGTH - suffix.length - ext.length),
  );
  return `${stem}${suffix}${ext}`;
}

/**
 * True when the project's Files writes land on its Drive. Shared workspace mode
 * keeps Files read-only because a second writer used to drift from the agent
 * tree; on the project VM the Drive is the one tree, so those writes are safe.
 */
export async function isProjectFilesWriteOnDrive(projectId: string): Promise<boolean> {
  return configured !== null && (await configured.isProjectOnDrive(projectId));
}

/**
 * `renameThen` for a Files rename or move of a file or folder, holding the
 * project's file-path lock (`lockProjectFilePaths`) from before the Drive rename
 * until the update commits: a mirror refresh that scans in between waits, then
 * sees the new path instead of writing a copy under it and trashing the old one.
 */
export async function renameFilesRowThen<T>(
  pool: PgPool,
  drive: FilesDriveWrite,
  projectId: string,
  rename: { from: string; to: string },
  update: (client: Pick<PgPool, "query">) => Promise<T>,
  expectedOnDrive: () => Promise<readonly string[]>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockProjectFilePaths(client, projectId, "exclusive");
    return await drive.renameThen(
      rename.from,
      rename.to,
      async () => {
        const updated = await update(client);
        await client.query("COMMIT");
        return updated;
      },
      expectedOnDrive,
    );
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** A Files row's project-relative path, the same resolution every Files reader uses. */
export async function resolveFilesRowDrivePath(
  queryable: Pick<PgPool, "query">,
  projectId: string,
  row: ProjectFilePathRow,
): Promise<string> {
  const path = (await resolveProjectFilePaths(queryable, projectId, [row])).get(row.id);
  if (!path) throw new Error(`project file path unresolved: ${row.id}`);
  return path;
}

/** The project-relative path of `name` inside a folder (or the root). */
export async function resolveFolderChildDrivePath(
  queryable: Pick<PgPool, "query">,
  projectId: string,
  parentFolderId: string | null,
  name: string,
): Promise<string> {
  if (parentFolderId === null) return name;
  const parent = await resolveProjectFolderPath(queryable, projectId, parentFolderId);
  if (!parent) throw new Error(`project folder path unresolved: ${parentFolderId}`);
  return `${parent}/${name}`;
}

/**
 * The paths of the live Files rows at a file id or under a folder id that the
 * mirror expects on the Drive: stored bytes of a mirrored kind, not owed to the
 * Drive (`MIRROR_NOT_ON_DRIVE_VERSION_METADATA_KEY`). The mirror trashes such a
 * row when its Drive file is gone; an owed row, a link or an empty folder it keeps.
 */
export async function listDriveExpectedPaths(
  queryable: Pick<PgPool, "query">,
  projectId: string,
  fileOrFolderId: string,
): Promise<string[]> {
  const rows = await queryable.query<ProjectFilePathRow>(
    `WITH RECURSIVE subtree(id) AS (
       SELECT id FROM project_folders WHERE id = $2 AND project_id = $1 AND deleted_at IS NULL
       UNION ALL
       SELECT f.id FROM project_folders f JOIN subtree s ON f.parent_folder_id = s.id WHERE f.deleted_at IS NULL
     )
     SELECT pf.id, pf.name, pf.parent_folder_id, pf.metadata FROM project_files pf
      WHERE pf.project_id = $1 AND pf.deleted_at IS NULL AND pf.upload_status = 'active'
        AND (pf.id = $2 OR pf.parent_folder_id IN (SELECT id FROM subtree))
        AND pf.current_version_id IS NOT NULL AND pf.kind = ANY($3::text[])
        AND (pf.metadata ->> $4) IS DISTINCT FROM pf.current_version_id::text`,
    [projectId, fileOrFolderId, [...DRIVE_MIRRORED_FILE_KINDS], MIRROR_NOT_ON_DRIVE_VERSION_METADATA_KEY],
  );
  return [...(await resolveProjectFilePaths(queryable, projectId, rows.rows)).values()];
}

/**
 * A short-held lease on the Drive of a project on its project VM, for the
 * worker-owned preview record (`.studio/preview`); null for any other project.
 */
export async function openProjectDriveForPreview(
  projectId: string,
  options: { ifAwake?: boolean } = {},
): Promise<ProjectDriveLease | null> {
  const deps = configured;
  if (!deps || !(await isProjectFilesWriteOnDrive(projectId))) return null;
  return deps.access.open({
    projectId,
    reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite,
    ...(options.ifAwake ? { ifAwake: true } : {}),
  });
}

/**
 * One file straight off the Drive of an awake project VM, for a chat read
 * Files has not mirrored yet. Never wakes a sleeping VM and gives up on a busy
 * one. Null when the Drive cannot answer now, or the file is absent, ignored by
 * the project (the mirror skips it too) or over `maxBytes`.
 */
export async function readDriveFileIfAwake(
  projectId: string,
  rawPath: string,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const deps = configured;
  if (!deps || !(await isProjectFilesWriteOnDrive(projectId))) return null;
  try {
    const bootstrappedId = await deps.access.readBootstrappedDriveId(projectId);
    // Before the Drive is bootstrapped Files is the truth, and a save could not check against the Drive.
    if (bootstrappedId === null) return null;
    const lease = await deps.access.open({
      projectId,
      reason: PROJECT_DRIVE_LEASE_REASONS.FileRead,
      ifAwake: true,
      slotWaitSignal: AbortSignal.timeout(PROJECT_DRIVE_READ_SLOT_WAIT_MS),
    });
    try {
      return lease.driveId === bootstrappedId ? await readUnmirroredDriveFile(lease, rawPath, maxBytes) : null;
    } finally {
      await lease.release();
    }
  } catch (error) {
    const expected =
      error instanceof VmUnavailableError ||
      error instanceof DriveBusyError ||
      error instanceof DrainInProgressError ||
      error instanceof PathRefusedError;
    if (!expected) {
      log.warn("live Drive read failed; answering the Files miss", {
        project_id: projectId,
        error: error instanceof Error ? error.name : String(error),
      });
    }
    return null;
  }
}

/**
 * The Drive's copy of a path Files holds no row for, as a chat reads it and a
 * conditional save of that read checks it: null when the project's ignore
 * setting keeps the path off the Drive (Files alone holds it), the path is
 * refused, absent or over `maxBytes`.
 */
export async function readUnmirroredDriveFile(
  lease: Pick<ProjectDriveLease, "readFile" | "readFiles">,
  rawPath: string,
  maxBytes: number,
): Promise<Uint8Array | null> {
  try {
    const path = parseProjectDrivePath(rawPath);
    if (matchesWorkspaceIgnoreRules(path, (await loadDriveIgnoreRules(lease)).rules)) return null;
    // `readFiles` answers null for a link, a folder or a file over the cap, where `readFile` throws.
    return (await lease.readFiles([{ path, maxBytes }])).get(path) ?? null;
  } catch (error) {
    if (error instanceof PathRefusedError) return null;
    throw error;
  }
}

/** One Files write: `drive` is null when it goes straight to the store. Dispose it after the store write. */
export interface FilesWrite extends AsyncDisposable {
  readonly drive: FilesDriveWrite | null;
}

export interface FilesWriteOptions {
  /** A background writer never wakes a sleeping VM: the open throws the 503 `PROJECT_DRIVE_VM_UNAVAILABLE` instead. */
  ifAwake?: boolean;
}

const STORE_WRITE: FilesWrite = { drive: null, [Symbol.asyncDispose]: async () => {} };

/** The 503s of a Drive a background writer cannot reach right now; any other open error still fails it. */
const DRIVE_UNREACHABLE_CODES: readonly string[] = [
  PROJECT_DRIVE_ERROR_CODES.VmUnavailable,
  PROJECT_DRIVE_ERROR_CODES.Busy,
  PROJECT_DRIVE_ERROR_CODES.DrainInProgress,
  DRIVE_BOOTSTRAP_PENDING,
];

/** A background Files write; `owed` when the Drive was out of reach and the writer must mark its row owed. */
export interface BackgroundFilesWrite extends FilesWrite {
  readonly owed: boolean;
}

/**
 * The Files write of a background writer (a finished upload, an import, a
 * generated take): it never wakes a sleeping VM nor fails on a busy one. When
 * the Drive is out of reach the bytes go to the store alone and `owed` is
 * true: the writer marks its row with `recordBootstrapSkippedRows`, so the
 * mirror keeps it and the next attach copies it onto the Drive.
 */
export async function openBackgroundFilesWrite(projectId: string): Promise<BackgroundFilesWrite> {
  try {
    const write = await openFilesWrite(projectId, { ifAwake: true });
    return { drive: write.drive, owed: false, [Symbol.asyncDispose]: () => write[Symbol.asyncDispose]() };
  } catch (error) {
    if (!(error instanceof WorkerError && DRIVE_UNREACHABLE_CODES.includes(error.code))) throw error;
    return { drive: null, owed: true, [Symbol.asyncDispose]: async () => {} };
  }
}

async function openFilesDriveLease(
  deps: DriveWriteThroughDeps,
  projectId: string,
  options: FilesWriteOptions,
): Promise<ProjectDriveLease> {
  try {
    return await deps.access.open({
      projectId,
      reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite,
      ...(options.ifAwake ? { ifAwake: true } : {}),
      // A queued Files write gives up after a bounded wait; a VM create or wake it started keeps going.
      slotWaitSignal: AbortSignal.timeout(PROJECT_DRIVE_FILES_SLOT_WAIT_MS),
    });
  } catch (error) {
    if (error instanceof DriveBusyError) {
      throw new WorkerError(PROJECT_FILES_BUSY_MESSAGE, PROJECT_DRIVE_ERROR_CODES.Busy, 503);
    }
    if (error instanceof DrainInProgressError) {
      throw new WorkerError(PROJECT_COMPUTER_BUSY_MESSAGE, PROJECT_DRIVE_ERROR_CODES.DrainInProgress, 503);
    }
    if (error instanceof VmUnavailableError) {
      throw new WorkerError(PROJECT_COMPUTER_UNAVAILABLE_MESSAGE, PROJECT_DRIVE_ERROR_CODES.VmUnavailable, 503);
    }
    throw error;
  }
}

/**
 * The Drive files under a folder Files could not take, by what brings each one
 * in: the reader names every group with its own reason and fix, never one
 * merged list with every reason at once.
 */
export interface DriveFolderLeftBehind {
  /** The project computer refused the read (`unreadablePaths`; a `dir/` is a whole folder). */
  unreadable: string[];
  /** Over the Files size cap, new or changed (`tooLargePaths`, `stalePaths`). */
  tooLarge: string[];
  /** A second file whose name differs from a kept one only by letter case. */
  caseTwins: string[];
  /** A name Files refuses: a segment with a backslash (`isSafePathSegment`). */
  unsafeNames: string[];
  /** Another writer kept changing it while it was copied (`conflictPaths`). */
  changing: string[];
}

/** Files could not take a folder from the Drive whole; `leftBehind` names the files, when known, by reason. */
export class DriveFolderCopyIncompleteError extends Error {
  constructor(
    readonly folder: string,
    readonly leftBehind: DriveFolderLeftBehind,
  ) {
    const paths = [
      ...new Set([
        ...leftBehind.unreadable,
        ...leftBehind.tooLarge,
        ...leftBehind.caseTwins,
        ...leftBehind.unsafeNames,
        ...leftBehind.changing,
      ]),
    ];
    super(
      `Files could not take all of ${folder} from the project computer${paths.length > 0 ? `: ${paths.slice(0, 10).join(", ")}` : ""}`,
    );
    this.name = "DriveFolderCopyIncompleteError";
  }
}

/**
 * Copy one folder (and everything under it) from the project's Drive into
 * Files now, for a reader that cannot wait for the turn to end: a site folder
 * publish reads Files. False when Files is the project's truth (no Drive, or
 * not bootstrapped yet). Throws `DriveFolderCopyIncompleteError` unless Files
 * holds every Drive file under the folder afterwards. A Files save still owed
 * to the Drive (`notOnDrivePaths`) is not left behind: it is newer than the
 * Drive, which the owed copy brings level, so it publishes as Files shows it.
 * Never wakes a sleeping VM.
 */
export async function copyFolderFromDriveIntoFiles(projectId: string, folder: string): Promise<boolean> {
  const deps = configured;
  if (!deps || !(await isProjectFilesWriteOnDrive(projectId))) return false;
  const lease = await openFilesDriveLease(deps, projectId, { ifAwake: true });
  let result: FilesMirrorRefreshResult | void;
  try {
    result = await deps.refreshMirror({ lease, paths: [folder] });
  } finally {
    await lease.release();
  }
  if (result?.status === "not_bootstrapped") return false;
  const leftBehind: DriveFolderLeftBehind = {
    unreadable: result?.unreadablePaths ?? [],
    tooLarge: result ? [...result.tooLargePaths, ...result.stalePaths] : [],
    caseTwins: result?.skippedPaths.filter((path) => path.split("/").every(isSafePathSegment)) ?? [],
    unsafeNames: result?.skippedPaths.filter((path) => !path.split("/").every(isSafePathSegment)) ?? [],
    changing: result?.conflictPaths ?? [],
  };
  if (!result || !isFilesMirrorCaughtUp(result) || Object.values(leftBehind).some((paths) => paths.length > 0)) {
    throw new DriveFolderCopyIncompleteError(folder, leftBehind);
  }
  return true;
}

/**
 * Open one Files write. On a bootstrapped project it lands on the Drive; before
 * the first bootstrap (or on a recreated Drive) it goes to the store under the
 * shared bootstrap lock, held until this write is disposed.
 */
export async function openFilesWrite(
  projectId: string | null | undefined,
  options: FilesWriteOptions = {},
): Promise<FilesWrite> {
  try {
    return await openFilesWriteOnce(projectId, options);
  } catch (error) {
    // A saturated database pool is the same "busy" a full slot queue is: try again in a moment.
    if (isPoolAcquireTimeout(error)) {
      throw new WorkerError(PROJECT_FILES_BUSY_MESSAGE, PROJECT_DRIVE_ERROR_CODES.Busy, 503);
    }
    throw error;
  }
}

async function openFilesWriteOnce(
  projectId: string | null | undefined,
  options: FilesWriteOptions,
): Promise<FilesWrite> {
  const deps = configured;
  if (!projectId || !deps || !(await isProjectFilesWriteOnDrive(projectId))) return STORE_WRITE;
  const bootstrappedId = await deps.access.readBootstrappedDriveId(projectId);
  if (bootstrappedId !== null) {
    const lease = await openFilesDriveLease(deps, projectId, options);
    if (lease.driveId === bootstrappedId) {
      const drive = createFilesDriveWrite(deps, lease);
      return { drive, [Symbol.asyncDispose]: () => drive[Symbol.asyncDispose]() };
    }
    await lease.release();
  }
  const hold = await deps.holdStoreWrite(projectId);
  if ((await deps.access.readBootstrappedDriveId(projectId).catch(() => bootstrappedId)) !== bootstrappedId) {
    // A bootstrap finished while this write waited (a first one, or one on a recreated Drive): the Drive is the truth now.
    await hold[Symbol.asyncDispose]();
    return openFilesWriteOnce(projectId, options);
  }
  return { drive: null, [Symbol.asyncDispose]: () => hold[Symbol.asyncDispose]() };
}

function createFilesDriveWrite(deps: DriveWriteThroughDeps, lease: ProjectDriveLease): FilesDriveWrite {
  const touched = new Set<string>();
  return {
    lease,
    async apply(changes) {
      for (const change of changes) {
        for (const path of await applyChange(deps, lease, change)) touched.add(path);
      }
    },
    async renameReporting(rawFrom, rawTo) {
      const from = parseProjectDrivePath(rawFrom);
      const to = parseProjectDrivePath(rawTo);
      const result = await lease.rename(from, to, { noReplace: true });
      if (result !== "renamed") return result;
      touched.add(from);
      touched.add(to);
      return "renamed";
    },
    async renameThen(rawFrom, rawTo, commit, expectedOnDrive) {
      const from = parseProjectDrivePath(rawFrom);
      const to = parseProjectDrivePath(rawTo);
      const result = await lease.rename(from, to, { noReplace: true });
      if (result === "exists") throw new DrivePathExistsError(to);
      touched.add(from);
      if (result === "absent") {
        const ignore = (await loadDriveIgnoreRules(lease)).rules;
        const gone = (await expectedOnDrive()).some((path) => !matchesWorkspaceIgnoreRules(path, ignore));
        if (gone) throw new DriveSourceGoneError(from);
        // Nothing of it was on the Drive yet (owed, links, ignored, empty): Files alone renames it.
        const committed = await commit();
        touched.add(to);
        return committed;
      }
      touched.add(to);
      try {
        return await commit();
      } catch (error) {
        await this.apply([{ kind: "rename", from: to, to: from }]).catch((undo) =>
          log.warn("Drive rename could not be undone after a failed update", {
            project_id: lease.projectId,
            error: String(undo),
          }),
        );
        throw error;
      }
    },
    stageStored(file) {
      return streamStoredFileToDriveTemp(lease, { ...file, path: parseProjectDrivePath(file.path) }, deps.proxyOrigin);
    },
    async stageBytes({ path: rawPath, bytes, teamId, storage }) {
      const path = parseProjectDrivePath(rawPath);
      if (bytes.byteLength <= DRIVE_INLINE_WRITE_MAX_BYTES) {
        const temp = driveStreamTempPath(path);
        try {
          await lease.writeFile(temp, bytes, { exclusive: true });
        } catch (error) {
          await lease.remove(temp).catch(() => undefined);
          throw error;
        }
        return temp;
      }
      // Under the project's files prefix, so the broker serves it without a row; deleted once streamed.
      const fileId = randomUUID();
      const storageKey = `teams/${teamId}/projects/${lease.projectId}/files/${fileId}/drive-staging`;
      const body = new Response(
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      ).body;
      if (!body) throw new Error(`Failed to create stream for ${path}`);
      await storage.put(storageKey, body, { contentType: "application/octet-stream", sizeBytes: bytes.byteLength });
      try {
        return await streamStoredFileToDriveTemp(
          lease,
          { path, fileId, storageKey, sizeBytes: bytes.byteLength },
          deps.proxyOrigin,
        );
      } finally {
        await storage.delete(storageKey).catch(() => undefined);
      }
    },
    async placeStaged(rawTemp, rawPath, options) {
      const temp = parseProjectDrivePath(rawTemp);
      const path = parseProjectDrivePath(rawPath);
      const result = await lease.rename(temp, path, { noReplace: options?.replace !== true }).catch(async (error) => {
        await lease.remove(temp).catch(() => undefined);
        throw error;
      });
      if (result !== "absent") touched.add(path);
      if (result !== "renamed") await lease.remove(temp).catch(() => undefined);
      return result;
    },
    async placeStagedIfUnchanged(rawTemp, rawPath, sha256) {
      const staged = parseProjectDrivePath(rawTemp);
      const path = parseProjectDrivePath(rawPath);
      // The swap below can leave another chat's page at the temp's name, and a
      // stream temp is swept once 90 minutes old, so the swap runs from a write
      // temp, which nothing sweeps. Beside the staged file: its folder exists.
      if (matchesWorkspaceIgnoreRules(path, (await loadDriveIgnoreRules(lease)).rules)) {
        // Files alone holds a page the ignore setting keeps off the Drive: the
        // mirror never brings the Drive's copy into Files, so a refusal could
        // never clear on reload. The save lands like an unconditional one.
        const placed = await lease.rename(staged, path).catch(async (error) => {
          await lease.remove(staged).catch(() => undefined);
          throw error;
        });
        if (placed !== "absent") touched.add(path);
        if (placed !== "renamed") await lease.remove(staged).catch(() => undefined);
        return placed === "exists" ? "changed" : placed;
      }
      const temp = driveWriteTempPath(staged);
      const moved = await lease.rename(staged, temp, { noReplace: true }).catch(async (error) => {
        // An answer lost after the rename leaves the bytes at the write temp:
        // nothing has swapped yet, so both are only this save's bytes.
        await lease.remove(staged).catch(() => undefined);
        await lease.remove(temp).catch(() => undefined);
        throw error;
      });
      if (moved !== "renamed") {
        await lease.remove(staged).catch(() => undefined);
        throw new Error("Staged Drive bytes disappeared before placement");
      }
      const replaced = await lease.replaceIfUnchanged(temp, path, sha256).catch(async (error) => {
        await lease.remove(temp).catch(() => undefined);
        throw error;
      });
      if (replaced === "changed_temp_kept") {
        // The temp may hold someone's work: a write that landed on the staged
        // file between the swap and the swap back, the page a third writer
        // displaced, or a file a writer may still hold, which the replace could
        // not drop under its lease (the save's own bytes, at worst). So it is
        // never deleted: it moves beside the page under the next free
        // `name (n).ext`, where the refresh below brings it into Files like any
        // new file.
        touched.add(path);
        const slash = path.lastIndexOf("/");
        const folder = slash < 0 ? null : path.slice(0, slash);
        const name = path.slice(slash + 1);
        let kept: Awaited<ReturnType<typeof renameToFreeDriveName>>;
        try {
          // Every numbered name, `(1)` to `(999)`, not the importers' short budget: this is the only copy of their write.
          kept = await renameToFreeDriveName(lease, temp, { folder, name, taken: [name], attempts: Infinity });
          // Every `name (n).ext` taken: a name of its own, which nothing else picks.
          for (let tries = 0; kept.kind === "taken" && tries < KEPT_WRITE_UNIQUE_NAME_TRIES; tries++) {
            kept = await renameToFreeDriveName(lease, temp, {
              folder,
              name: withNameTag(name, randomUUID().slice(0, 8)),
              taken: [],
              attempts: 1,
            });
          }
        } catch (error) {
          // The Drive stopped answering: the write stays at the temp, which
          // nothing sweeps, so the log names it for recovery.
          log.error("A concurrent Drive write could not be moved beside the page; it stays at its temp name", {
            project_id: lease.projectId,
            path,
            temp,
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
        if (kept.kind === "placed") {
          const keptPath = parseProjectDrivePath(folder ? `${folder}/${kept.name}` : kept.name);
          touched.add(keptPath);
          log.warn("A conditional Drive save kept a file it could not safely delete beside the page", {
            project_id: lease.projectId,
            path,
            kept: keptPath,
          });
        } else if (kept.kind === "absent") {
          // Nothing at the temp: a replace whose answer was lost may have
          // finished, so the save may have landed. The refresh below brings
          // whatever the page now holds into Files.
          log.warn("A conditional Drive replace left no temp to keep; the save may have landed", {
            project_id: lease.projectId,
            path,
          });
        } else {
          // No free name: the temp stays (Files doesn't show it, and nothing
          // sweeps it), so the log names it for recovery.
          log.error("A concurrent Drive write was left at its temp name", {
            project_id: lease.projectId,
            path,
            temp,
          });
        }
        return "changed";
      }
      // Missing on the Drive is a change: another chat deleted it.
      const result = replaced === "absent_target" ? "changed" : replaced;
      if (result !== "absent") touched.add(path);
      if (result !== "renamed") await lease.remove(temp).catch(() => undefined);
      return result;
    },
    async writeStoredUnderFreeName(file, target) {
      const pathOf = (name: string) => parseProjectDrivePath(target.folder ? `${target.folder}/${name}` : name);
      // One stream, then a no-replace rename per candidate name.
      const temp = await streamStoredFileToDriveTemp(lease, { ...file, path: pathOf(target.name) }, deps.proxyOrigin);
      try {
        const placed = await renameToFreeDriveName(lease, temp, { ...target, attempts: FREE_NAME_ATTEMPTS });
        if (placed.kind === "absent") throw new Error("stored file stream wrote nothing");
        if (placed.kind === "taken") throw new DrivePathExistsError(pathOf(target.name));
        touched.add(pathOf(placed.name));
        return placed.name;
      } finally {
        await lease.remove(temp).catch(() => undefined);
      }
    },
    async freeName(target) {
      const taken = new Set(Array.from(target.taken, (name) => name.toLowerCase()));
      for (const name of fileNameCandidates(target.name)) {
        if (taken.has(name.toLowerCase())) continue;
        const onDrive = await probeDrivePath(
          lease,
          parseProjectDrivePath(target.folder ? `${target.folder}/${name}` : name),
        );
        if (onDrive === "free") return name;
        if (onDrive === "unknown") return null;
      }
      return null;
    },
    async [Symbol.asyncDispose]() {
      try {
        if (touched.size > 0) await deps.refreshMirror({ lease, paths: [...touched] });
      } catch (error) {
        // The Drive already holds the change; the next refresh mirrors it.
        log.warn("per-path mirror refresh failed", { project_id: lease.projectId, error: String(error) });
      } finally {
        await lease.release();
        if (touched.size > 0) {
          await deps
            .publishChanged?.(lease.projectId, [...touched])
            .catch((error) =>
              log.warn("Files change hint failed", { project_id: lease.projectId, error: String(error) }),
            );
        }
      }
    },
  };
}

/**
 * Move `temp` onto the first `name (n).ext` in `folder` (null: the root) that
 * is free on the Drive and not among `taken`, one no-replace rename per
 * candidate, so nothing there is ever replaced; at most `attempts` renames.
 * `placed` names the file it became; `absent` means `temp` was gone; `taken`
 * means no free name was found.
 */
export async function renameToFreeDriveName(
  lease: ProjectDriveLease,
  temp: string,
  target: { folder: string | null; name: string; taken: Iterable<string>; attempts: number },
): Promise<{ kind: "placed"; name: string } | { kind: "absent" } | { kind: "taken" }> {
  const taken = new Set(Array.from(target.taken, (name) => name.toLowerCase()));
  let attempts = target.attempts;
  for (const candidate of fileNameCandidates(target.name)) {
    if (taken.has(candidate.toLowerCase())) continue;
    if (attempts-- <= 0) break;
    const path = parseProjectDrivePath(target.folder ? `${target.folder}/${candidate}` : candidate);
    const result = await lease.rename(temp, path, { noReplace: true });
    if (result === "renamed") return { kind: "placed", name: candidate };
    if (result === "absent") return { kind: "absent" };
  }
  return { kind: "taken" };
}

async function applyChange(
  deps: DriveWriteThroughDeps,
  lease: ProjectDriveLease,
  change: DriveFilesChange,
): Promise<string[]> {
  switch (change.kind) {
    case "write": {
      const path = parseProjectDrivePath(change.path);
      if (change.bytes.byteLength > DRIVE_INLINE_WRITE_MAX_BYTES) {
        throw new Error(`Drive write of ${path} is too large to send inline; stream it from storage`);
      }
      const result = await lease.writeFile(path, change.bytes, { exclusive: change.exclusive === true });
      if (result === "exists") throw new DrivePathExistsError(path);
      return [path];
    }
    case "write_stored": {
      const path = parseProjectDrivePath(change.path);
      const result = await fetchStoredFileIntoDrive(lease, { ...change, path }, deps.proxyOrigin);
      if (result === "exists") throw new DrivePathExistsError(path);
      return [path];
    }
    case "make_directory":
      await lease.makeDirectory(parseProjectDrivePath(change.path));
      return [change.path];
    case "rename": {
      const from = parseProjectDrivePath(change.from);
      const to = parseProjectDrivePath(change.to);
      if ((await lease.rename(from, to, { noReplace: true })) === "exists") throw new DrivePathExistsError(to);
      return [from, to];
    }
    case "delete":
      return deleteOnDrive(lease, change.paths, change.folder);
  }
}

async function deleteOnDrive(
  lease: ProjectDriveLease,
  rawPaths: readonly string[],
  rawFolder: string | undefined,
): Promise<string[]> {
  const paths = rawPaths.map(parseProjectDrivePath);
  const folder = rawFolder === undefined ? undefined : parseProjectDrivePath(rawFolder);
  const ignore = (await loadDriveIgnoreRules(lease)).rules;
  const removed: string[] = [];
  for (const path of paths) {
    if (matchesWorkspaceIgnoreRules(path, ignore)) continue;
    if ((await lease.remove(path)) === "removed") removed.push(path);
  }
  if (folder === undefined || matchesWorkspaceIgnoreRules(folder, ignore, true)) return removed;
  for (const directory of emptiedFolderCandidates(folder, removed)) {
    if ((await lease.remove(directory)) === "removed") removed.push(directory);
  }
  return removed;
}

/** The folder and every folder between it and a removed path, deepest first. */
export function emptiedFolderCandidates(folder: string, removed: readonly string[]): string[] {
  const candidates = new Set<string>([folder]);
  for (const path of removed) {
    if (!path.startsWith(`${folder}/`)) continue;
    const segments = path.split("/");
    for (let depth = segments.length - 1; depth > folder.split("/").length; depth--) {
      candidates.add(segments.slice(0, depth).join("/"));
    }
  }
  return [...candidates].sort((a, b) => b.split("/").length - a.split("/").length);
}
