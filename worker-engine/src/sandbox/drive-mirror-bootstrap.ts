/**
 * Files -> Drive reconcile in which Files wins (L3 item 4, C3).
 *
 * Runs on every turn attach to a project VM before anything else is admitted.
 * When `project_drive_state.bootstrapped_drive_id` already equals the mounted
 * Drive's id it does nothing. The id is NULL for a project that never ran on
 * its Drive, and is cleared whenever the project runs off its Drive
 * (DigitalOcean attached, Vercel off): Files was the truth meanwhile. Under the
 * advisory lock `project-drive-bootstrap:<projectId>` it then:
 * - streams every live Files row the Drive lacks, with no seed rules, so
 *   binaries, dotfiles, huge files, `.git/` and SQLite `*-wal`/`*-shm` all go;
 *   it skips only the project's own `ignore` entries, exactly as written;
 * - on paths the mirror shows (not ignored by the project's config),
 *   lets Files win only where Files changed while the project ran off its
 *   Drive: it overwrites a row whose current version is newer than `left_drive_at`
 *   (never a row still stale, whose newer bytes exist only on the Drive) and removes a
 *   path only when its Files row was trashed after that moment (even after an
 *   incomplete mirror scan: the trash is explicit), plus the old path of a file
 *   Files moved (only after a complete scan). Everything else on the Drive stays;
 *   the whole-project refresh after this run brings it into Files.
 * A first run on a fresh Drive is therefore a plain copy. Every step is
 * idempotent, so a crashed or timed-out run is safe to repeat. The id is
 * written last; then the old `proj-<projectId>` cache Drive is deleted by exact name.
 *
 * The turn waits only for the regular files. A missing file over
 * `DRIVE_BOOTSTRAP_FOREGROUND_MAX_BYTES`, and any file whose copy failed, is
 * recorded as owed to the Drive (the mirror keeps its Files row) and copied
 * afterwards in the background by `copyOwedFilesToDrive`, at every attach until it lands.
 */

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { DEV_SERVER_CONFIG_FILE } from "@/agent/dev-server-config.ts";
import { isIgnoredWorkspacePath } from "@/agent/workspace.ts";
import { GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES } from "@/agent/workspace-file-limits.ts";
import { loadWorkspaceIgnoreRules } from "@/agent/workspace-ignore-rules.ts";
import type { ProjectVmLockPool } from "@/queue/project-vm-lifecycle-lock.ts";
import { holdsOtherBytes, isUnplacedFirstSave, scanDriveFile } from "@/queue/turn-workspace-export.ts";
import { createLogger } from "@/shared/logger.ts";
import { runInLanes } from "@/shared/run-in-lanes.ts";
import { driveIgnoreFileReader, loadDriveIgnoreRules } from "./drive-runtime-config.ts";
import {
  DrainInProgressError,
  PathRefusedError,
  type ProjectDriveAccess,
  type ProjectDriveLease,
  parseProjectDrivePath,
  VmUnavailableError,
} from "./project-drive-access.ts";

const log = createLogger("drive-mirror-bootstrap");

/** A bootstrap holds its lock at most this long; a turn waits at most this long for one. */
export const DRIVE_BOOTSTRAP_TIMEOUT_MS = 30 * 60_000;
export const DRIVE_BOOTSTRAP_PENDING = "PROJECT_DRIVE_BOOTSTRAP_PENDING";
export const DRIVE_BOOTSTRAP_PENDING_MESSAGE =
  "This project's files are still being moved to its computer. Try again in a few minutes.";
/**
 * A missing file larger than this is copied after the turn starts, never
 * before its first reply: a project's big uploads (hundreds of MB each) take
 * minutes to stream.
 */
export const DRIVE_BOOTSTRAP_FOREGROUND_MAX_BYTES = 32 * 1024 * 1024;
/**
 * The Drive listing (metadata first, then only the candidates hashed) gives up
 * after this long; the bootstrap then stays pending and the next attach retries.
 */
const DRIVE_BOOTSTRAP_SCAN_TIMEOUT_MS = 10 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The bootstrap did not finish in time (or another worker holds it past the wait); nothing was marked done. */
export class DriveBootstrapPendingError extends Error {
  readonly code = DRIVE_BOOTSTRAP_PENDING;
  constructor() {
    super(DRIVE_BOOTSTRAP_PENDING_MESSAGE);
    this.name = "DriveBootstrapPendingError";
  }
}

/** One live Files row to copy; the stream lane fetches exactly this version. */
export interface DriveBootstrapRow {
  fileId: string;
  versionId: string | null;
  path: string;
  sizeBytes: number;
  /** sha256 of the row's current version; null when unknown (then only the size is compared). */
  checksum: string | null;
  /** The mirror marked the row's current version stale: newer, over-cap bytes exist only on the Drive. */
  stale?: boolean;
}

/** What changed in Files while the project ran off its Drive; empty for a project that never left it. */
export interface OffDriveChanges {
  /** Live rows whose bytes or place changed after the project left its Drive. */
  changedPaths: ReadonlySet<string>;
  /** Paths whose Files row was trashed after the project left its Drive and that have no live row now. */
  trashedPaths: ReadonlySet<string>;
  /** The last mirror scan hit a cap: Files may lack Drive paths, so nothing is removed by inference. */
  mirrorIncomplete: boolean;
  /** The project ran off its Drive since its last bootstrap (`left_drive_at` is set). */
  left: boolean;
  /**
   * `files_refresh_pending`: Files may lack Drive files no refresh brought in
   * yet, so a Drive file with no Files row is not inferred moved away.
   */
  refreshPending?: boolean;
}

export const NO_OFF_DRIVE_CHANGES: OffDriveChanges = {
  changedPaths: new Set(),
  trashedPaths: new Set(),
  mirrorIncomplete: false,
  left: false,
};

export interface DriveBootstrapDeps {
  access: Pick<ProjectDriveAccess, "readBootstrappedDriveId" | "writeBootstrappedDriveId">;
  listFilesRows(projectId: string): Promise<DriveBootstrapRow[]>;
  /** Every live Files folder's project-relative path, so an empty folder reaches the Drive too. */
  listFolderPaths(projectId: string): Promise<string[]>;
  /** Files changes since the project left its Drive; Files wins only on these. */
  readOffDriveChanges(projectId: string): Promise<OffDriveChanges>;
  /**
   * Mark rows owed to the Drive (deferred big files, failed copies): the mirror
   * keeps them in Files instead of trashing them, and the background copy retries them.
   */
  recordOwedRows(projectId: string, rows: readonly DriveBootstrapRow[]): Promise<void>;
  /**
   * The write-through stream lane: put this stored version at `row.path`;
   * without `replace` it never replaces ("exists"). Bytes are fetched INSIDE the
   * VM through the read-only stream broker action (L3 item 6), never piped as
   * `runAsApp` stdin (Vercel rejects it); small files may use `lease.writeFile`.
   */
  streamToDrive(input: {
    lease: ProjectDriveLease;
    row: DriveBootstrapRow;
    signal: AbortSignal;
    replace?: boolean;
  }): Promise<"written" | "exists">;
  /** Copies in flight at once (default 1); each copy is a few VM round trips. */
  copyConcurrency?: number;
  /** Hold the bootstrap lock for `fn`; throw `DriveBootstrapPendingError` after `waitMs` without it. */
  withLock<T>(projectId: string, waitMs: number, fn: () => Promise<T>): Promise<T>;
  /** Delete one Drive by exact name; a missing Drive is "absent". */
  deleteDriveByName(name: string): Promise<"deleted" | "absent">;
  now?: () => number;
}

/** Old cache Drives already gone, per worker process: the delete is retried at the next attach until it lands. */
const cleanedCacheDrives = new Set<string>();

/** The pre-L3 cache Drive name, `proj-<uuid>`; never any other prefix. */
export function oldCacheDriveName(projectId: string): string {
  if (!UUID.test(projectId)) throw new Error("Invalid project id for the old cache Drive");
  return `proj-${projectId}`;
}

function drivePath(path: string): string | null {
  try {
    return parseProjectDrivePath(path);
  } catch (error) {
    if (error instanceof PathRefusedError) return null;
    throw error;
  }
}

export interface EnsureDriveBootstrappedInput {
  lease: ProjectDriveLease;
  deps: DriveBootstrapDeps;
  /** How long a turn waits for a bootstrap another worker runs (`DRIVE_BOOTSTRAP_TIMEOUT_MS`). */
  waitMs: number;
}

/** Returns once the mounted Drive is bootstrapped; throws `DriveBootstrapPendingError` when it is not yet. */
export async function ensureDriveBootstrapped(input: EnsureDriveBootstrappedInput): Promise<"ready" | "bootstrapped"> {
  const { lease, deps } = input;
  const projectId = lease.projectId;
  let outcome: "ready" | "bootstrapped" = "ready";
  if ((await deps.access.readBootstrappedDriveId(projectId)) !== lease.driveId) {
    outcome = await deps.withLock(projectId, input.waitMs, () => copyMissingFiles(lease, deps));
  }
  await deleteOldCacheDrive(projectId, deps);
  return outcome;
}

async function copyMissingFiles(lease: ProjectDriveLease, deps: DriveBootstrapDeps): Promise<"ready" | "bootstrapped"> {
  const projectId = lease.projectId;
  // Another worker may have finished while this one waited for the lock.
  if ((await deps.access.readBootstrappedDriveId(projectId)) === lease.driveId) return "ready";
  const now = deps.now ?? Date.now;
  const deadline = now() + DRIVE_BOOTSTRAP_TIMEOUT_MS;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), DRIVE_BOOTSTRAP_TIMEOUT_MS);
  try {
    const offDrive = await deps.readOffDriveChanges(projectId);
    const rows = (await deps.listFilesRows(projectId)).sort(
      (a, b) => Number(b.path === DEV_SERVER_CONFIG_FILE) - Number(a.path === DEV_SERVER_CONFIG_FILE),
    );
    // The config goes first, so the user's own ignore entries are read from the Drive copy.
    // It replaces the Drive's copy only when Files changed it off the Drive, like any other row.
    const config = rows[0]?.path === DEV_SERVER_CONFIG_FILE ? rows[0] : null;
    if (config) {
      const replace = offDrive.changedPaths.has(config.path) && config.stale !== true;
      await deps.streamToDrive({ lease, row: config, signal: abort.signal, replace });
    }
    const own = await loadWorkspaceIgnoreRules(driveIgnoreFileReader(lease));
    // The project's own entries only; a setting that cannot be applied skips nothing.
    const skip = own.usable ? own.rules : [];
    // Overwrites and removals stay on what the mirror shows: a path the config ignores is never touched.
    const shown = await loadDriveIgnoreRules(lease);
    const visible = (path: string) => shown.usable && !isIgnoredWorkspacePath(path, shown.rules);
    const scanSignal = AbortSignal.any([abort.signal, AbortSignal.timeout(DRIVE_BOOTSTRAP_SCAN_TIMEOUT_MS)]);
    const scanDrive = (input: { paths?: string[]; hashMaxBytes: number }) =>
      lease
        .scan({
          ...input,
          ignore: skip,
          maxEntries: Number.MAX_SAFE_INTEGER,
          maxDirectories: Number.MAX_SAFE_INTEGER,
          signal: scanSignal,
        })
        .catch((error) => {
          // A listing that ran out of time is a pending bootstrap, retried at the next attach.
          if (scanSignal.aborted) throw new DriveBootstrapPendingError();
          throw error;
        });
    // Metadata first: a big Drive (dependencies, a git history) is listed, never read whole.
    const existing = await scanDrive({ hashMaxBytes: -1 });
    const onDrive = new Map(
      existing.entries.filter((entry) => entry.kind === "file").map((entry) => [entry.path, entry]),
    );
    const copyable = rows.filter(
      (row) => row !== config && drivePath(row.path) && !isIgnoredWorkspacePath(row.path, skip),
    );
    const inFiles = new Set(rows.map((row) => row.path));
    // Files may win only on a row it changed off the Drive.
    const mayWin = (row: DriveBootstrapRow): boolean =>
      offDrive.changedPaths.has(row.path) && row.stale !== true && visible(row.path);
    const inferMoves = offDrive.left && !offDrive.mirrorIncomplete && offDrive.refreshPending !== true;
    const arrivingSizes = new Set(
      copyable.filter((row) => !onDrive.has(row.path) && row.checksum).map((row) => row.sizeBytes),
    );
    // Only these are hashed: a same-size row Files may win, and a leftover Drive file a moved row may match.
    const hashPaths = [
      ...copyable.filter((row) => mayWin(row) && row.checksum && onDrive.get(row.path)?.size === row.sizeBytes),
      ...(inferMoves
        ? [...onDrive.values()].filter(
            (entry) =>
              !inFiles.has(entry.path) &&
              !offDrive.trashedPaths.has(entry.path) &&
              visible(entry.path) &&
              arrivingSizes.has(entry.size),
          )
        : []),
    ].map((item) => item.path);
    if (hashPaths.length > 0) {
      const hashed = await scanDrive({ paths: hashPaths, hashMaxBytes: GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES });
      for (const entry of hashed.entries) {
        if (entry.kind === "file" && onDrive.has(entry.path)) onDrive.set(entry.path, entry);
      }
    }
    const differs = (row: DriveBootstrapRow): boolean => {
      const entry = onDrive.get(row.path);
      if (!entry) return false;
      if (entry.sha256 !== null && row.checksum) return entry.sha256 !== row.checksum.toLowerCase();
      return entry.size !== row.sizeBytes;
    };
    // Large files stream like any other.
    const filesWins = (row: DriveBootstrapRow): boolean => mayWin(row) && differs(row);
    const wanted = copyable
      .filter((row) => !onDrive.has(row.path) || filesWins(row))
      .map((row) => ({ row, replace: onDrive.has(row.path) }));
    // A Files-wins overwrite always goes now: until it lands the Drive holds older bytes the mirror would keep.
    const deferred = wanted.filter(
      ({ row, replace }) => !replace && row.sizeBytes > DRIVE_BOOTSTRAP_FOREGROUND_MAX_BYTES,
    );
    const pending = wanted.filter((entry) => !deferred.includes(entry));
    /**
     * A file Files moved or renamed off the Drive arrives at its new path; its
     * old Drive path has no Files row and the same bytes. Removed only when the
     * bytes match one-to-one, so a lone copy the user kept is never taken.
     */
    const movedAwayPaths = (): string[] => {
      const arriving = new Map<string, number>();
      for (const { row, replace } of wanted) {
        const hash = row.checksum?.toLowerCase();
        if (!replace && hash) arriving.set(hash, (arriving.get(hash) ?? 0) + 1);
      }
      const left = new Map<string, string[]>();
      for (const [path, entry] of onDrive) {
        if (inFiles.has(path) || offDrive.trashedPaths.has(path) || !visible(path) || !entry.sha256) continue;
        left.set(entry.sha256, [...(left.get(entry.sha256) ?? []), path]);
      }
      return [...left].flatMap(([hash, paths]) => (arriving.get(hash) === paths.length ? paths : []));
    };
    // An explicit trash is removed even after a capped scan: the user asked for it.
    const removals = [...onDrive.keys()].filter(
      (path) => !inFiles.has(path) && offDrive.trashedPaths.has(path) && visible(path),
    );
    if (inferMoves) removals.push(...movedAwayPaths());
    let copied = 0;
    const failed: Array<{ row: DriveBootstrapRow; error: unknown }> = [];
    // Every lane settles before the lock is released; the first failure stops the rest.
    await runInLanes(
      pending,
      deps.copyConcurrency ?? 1,
      async (next) => {
        if (now() >= deadline) throw new DriveBootstrapPendingError();
        try {
          const written = await deps.streamToDrive({
            lease,
            row: next.row,
            signal: abort.signal,
            replace: next.replace,
          });
          if (written === "written") copied++;
        } catch (error) {
          if (isWholeRunFailure(error) || abort.signal.aborted) throw error;
          if (next.replace) {
            // An owed copy never replaces, so a Files-wins overwrite that did not land
            // must not be marked done: the mirror would take the older Drive bytes back.
            log.warn("project drive bootstrap could not overwrite a file Files changed; it stays pending", {
              project_id: projectId,
              file_id: next.row.fileId,
              error: String(error).slice(0, 300),
            });
            throw new DriveBootstrapPendingError();
          }
          // One file the Drive cannot take now (a slow stream, a missing stored
          // object) must not block the project: it stays owed and is retried.
          failed.push({ row: next.row, error });
        }
      },
      abort.signal,
    );
    if (failed.length > 0) {
      // Logged first: when the probe below throws, its error is the one that propagates.
      log.warn("project drive bootstrap could not copy files; while the VM answers they stay owed and are retried", {
        project_id: projectId,
        failed: failed.length,
        file_ids: failed.slice(0, 20).map(({ row }) => row.fileId),
        error: String(failed[0]?.error).slice(0, 300),
      });
      // Per-file failures only while the VM still answers; otherwise the whole run
      // failed, and the probe's own error names why (the copies only echo it).
      await lease.readFile(`.somic-probe-${randomUUID()}`, { maxBytes: 0 });
    }
    // An empty Files folder has no file to carry it onto the Drive; a folder with files is made by their copy.
    const onDriveAny = new Set(existing.entries.map((entry) => entry.path));
    const holdsRow = (folder: string) => rows.some((row) => row.path.startsWith(`${folder}/`));
    for (const folder of await deps.listFolderPaths(projectId)) {
      if (now() >= deadline || abort.signal.aborted) throw new DriveBootstrapPendingError();
      if (!drivePath(folder) || isIgnoredWorkspacePath(folder, skip) || onDriveAny.has(folder) || holdsRow(folder)) {
        continue;
      }
      await lease.makeDirectory(folder).catch((error) => {
        // A file already at that path (or a link) keeps it; the folder is skipped, not the project.
        if (!(error instanceof PathRefusedError) && !(error instanceof Error && /not_directory/.test(error.message))) {
          throw error;
        }
      });
    }
    const owed = [...deferred.map(({ row }) => row), ...failed.map(({ row }) => row)];
    // Before the id is written: the first refresh must already see them as kept, not deleted.
    if (owed.length > 0) await deps.recordOwedRows(projectId, owed);
    for (const path of removals) {
      if (now() >= deadline || abort.signal.aborted) throw new DriveBootstrapPendingError();
      await lease.remove(path);
    }
    if (now() >= deadline || abort.signal.aborted) throw new DriveBootstrapPendingError();
    await deps.access.writeBootstrappedDriveId(projectId, lease.driveId);
    log.info("project drive bootstrapped", {
      project_id: projectId,
      drive_id: lease.driveId,
      copied,
      failed: failed.length,
      deferred: deferred.length,
      removed: removals.length,
    });
    return "bootstrapped";
  } catch (error) {
    if (abort.signal.aborted && !(error instanceof DriveBootstrapPendingError)) throw new DriveBootstrapPendingError();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** The VM or the run itself is gone: no file can be copied, so the bootstrap stops unmarked. */
function isWholeRunFailure(error: unknown): boolean {
  return (
    error instanceof DriveBootstrapPendingError ||
    error instanceof VmUnavailableError ||
    error instanceof DrainInProgressError
  );
}

export interface OwedCopyDeps {
  streamToDrive: DriveBootstrapDeps["streamToDrive"];
  /** The rows landed on the Drive (or a file now sits at their path): no longer owed. */
  clearOwedRows(projectId: string, rows: readonly DriveBootstrapRow[]): Promise<void>;
  /**
   * SHA-256 digests of this row's other (older) versions: a Drive file at its
   * path with one of these is the row's own earlier save, which the owed one replaces.
   */
  olderVersionDigests(projectId: string, row: DriveBootstrapRow): Promise<ReadonlySet<string>>;
  copyConcurrency?: number;
  /** Stops the copies (the background catch-up's cap); what did not land stays owed. */
  signal: AbortSignal;
}

/**
 * Copy the files owed to the Drive (`recordOwedRows`), off the turn's path.
 * Each stream has its own size-based budget and the whole run stops at
 * `deps.signal`; a failed file stays owed and the next attach retries it, while
 * Files keeps the copy, so nothing is lost. A file already at the path is
 * replaced only when it is this row's own earlier version (a re-save made while
 * the VM slept, later save wins). Any other file there is newer Drive truth,
 * unless the row has no earlier version: its bytes were never on the Drive, so
 * that file is another one, and the row stays owed until the mirror moves it to
 * a free name (`isUnplacedFirstSave`).
 */
export async function copyOwedFilesToDrive(
  lease: ProjectDriveLease,
  rows: readonly DriveBootstrapRow[],
  deps: OwedCopyDeps,
): Promise<{ landed: number; failed: number }> {
  const { signal } = deps;
  let landed = 0;
  let failed = 0;
  // A gone VM or the cap stops every lane; all of them settle before the caller lets the lease go.
  await runInLanes(
    rows.filter((row) => drivePath(row.path)),
    deps.copyConcurrency ?? 1,
    async (row) => {
      try {
        if ((await deps.streamToDrive({ lease, row, signal })) === "exists") {
          const older = await deps.olderVersionDigests(lease.projectId, row);
          const onDrive = await scanDriveFile(lease, row.path, row.sizeBytes, signal);
          if (onDrive?.sha256 && older.has(onDrive.sha256)) {
            await deps.streamToDrive({ lease, row, signal, replace: true });
          } else if (
            onDrive &&
            holdsOtherBytes(row, onDrive) &&
            isUnplacedFirstSave({ notOnDrive: true, checksum: row.checksum?.toLowerCase() ?? null }, older)
          ) {
            return;
          }
        }
        await deps.clearOwedRows(lease.projectId, [row]);
        landed++;
      } catch (error) {
        if (isWholeRunFailure(error) || signal.aborted) throw error;
        failed++;
        log.warn("a file owed to the project drive did not copy; it stays owed", {
          project_id: lease.projectId,
          file_id: row.fileId,
          size_bytes: row.sizeBytes,
          error: String(error).slice(0, 300),
        });
      }
    },
    signal,
  );
  return { landed, failed };
}

async function deleteOldCacheDrive(projectId: string, deps: DriveBootstrapDeps): Promise<void> {
  if (cleanedCacheDrives.has(projectId)) return;
  if ((await deps.access.readBootstrappedDriveId(projectId)) === null) return;
  try {
    await deps.deleteDriveByName(oldCacheDriveName(projectId));
    cleanedCacheDrives.add(projectId);
  } catch (error) {
    // Retried at the next attach.
    log.warn("old project cache drive delete failed", {
      project_id: projectId,
      error: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
    });
  }
}

/** A Files write waits this long for a running bootstrap, then fails with the pending copy. */
export const DRIVE_BOOTSTRAP_STORE_WRITE_WAIT_MS = 30_000;

function bootstrapLockKey(projectId: string): string {
  return `project-drive-bootstrap:${projectId}`;
}

/** A lock connection, or the pending error once the wait deadline passes first. */
async function connectBefore(lockPool: ProjectVmLockPool, deadline: number) {
  const remaining = deadline - Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const connecting = lockPool.connect();
  try {
    return await Promise.race([
      connecting,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DriveBootstrapPendingError()), Math.max(1, remaining));
      }),
    ]);
  } catch (error) {
    // A connection that arrives after the deadline goes straight back to the pool.
    void connecting.then((client) => client.release()).catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The store side of the bootstrap lock: a Files write before the first
 * bootstrap holds it shared until the write is disposed. Writes never block each
 * other; a bootstrap (exclusive) waits for them and then lists their rows. A
 * write that finds a bootstrap running polls until `waitMs`, then throws
 * `DriveBootstrapPendingError` having changed nothing.
 */
export function createDriveBootstrapStoreWriteHold(
  lockPool: ProjectVmLockPool,
  options: { waitMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<unknown> } = {},
): (projectId: string) => Promise<AsyncDisposable> {
  const pollMs = Math.max(1, Math.floor(options.pollMs ?? DRIVE_BOOTSTRAP_LOCK_POLL_MS));
  const pause = options.sleep ?? ((ms: number) => sleep(ms));
  return async (projectId) => {
    const key = bootstrapLockKey(projectId);
    const deadline = Date.now() + Math.max(0, options.waitMs ?? DRIVE_BOOTSTRAP_STORE_WRITE_WAIT_MS);
    for (;;) {
      const client = await connectBefore(lockPool, deadline);
      let locked = false;
      try {
        const tried = await client.query(`SELECT pg_try_advisory_lock_shared(hashtextextended($1, 0)) AS acquired`, [
          key,
        ]);
        locked = tried.rows[0]?.acquired === true;
      } catch (error) {
        client.release(true);
        throw error;
      }
      if (locked) {
        return {
          async [Symbol.asyncDispose]() {
            const unlocked = await client
              .query(`SELECT pg_advisory_unlock_shared(hashtextextended($1, 0)) AS unlocked`, [key])
              .then((result) => result.rows[0]?.unlocked === true)
              .catch(() => false);
            client.release(unlocked ? undefined : true);
          },
        };
      }
      client.release();
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new DriveBootstrapPendingError();
      await pause(Math.min(pollMs, remaining));
    }
  };
}

/** A waiter retries the bootstrap lock this often, holding no connection in between. */
export const DRIVE_BOOTSTRAP_LOCK_POLL_MS = 500;

/**
 * The PostgreSQL bootstrap lock on the dedicated lock pool: a session advisory
 * lock taken with `pg_try_advisory_lock`. A waiter polls until `waitMs` and
 * returns its connection between tries, so a long bootstrap never pins a
 * connection per waiting turn or Files write; only the holder keeps one.
 */
export function createDriveBootstrapLock(
  lockPool: ProjectVmLockPool,
  options: { pollMs?: number; sleep?: (ms: number) => Promise<unknown> } = {},
): DriveBootstrapDeps["withLock"] {
  const pollMs = Math.max(1, Math.floor(options.pollMs ?? DRIVE_BOOTSTRAP_LOCK_POLL_MS));
  const pause = options.sleep ?? ((ms: number) => sleep(ms));
  return async (projectId, waitMs, fn) => {
    const key = bootstrapLockKey(projectId);
    const deadline = Date.now() + Math.max(0, waitMs);
    for (;;) {
      const client = await connectBefore(lockPool, deadline);
      let locked = false;
      try {
        const tried = await client.query(`SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired`, [key]);
        locked = tried.rows[0]?.acquired === true;
      } catch (error) {
        client.release(true);
        throw error;
      }
      if (locked) {
        try {
          return await fn();
        } finally {
          const unlocked = await client
            .query(`SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked`, [key])
            .then((result) => result.rows[0]?.unlocked === true)
            .catch(() => false);
          // An unlock that did not unlock leaves ownership uncertain: drop the session.
          client.release(unlocked ? undefined : true);
        }
      }
      client.release();
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new DriveBootstrapPendingError();
      await pause(Math.min(pollMs, remaining));
    }
  };
}
