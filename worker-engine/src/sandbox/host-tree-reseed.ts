/**
 * Re-seeding the host project folder from Files after the project ran on its
 * project Drive.
 *
 * Drive turns never write the host folder, so after a Drive period it holds
 * pre-Drive bytes, and the ordinary per-turn seed keeps every existing host
 * file. The first host or DigitalOcean turn after the project left its Drive
 * makes the folder match Files instead, on the reconcile rules the Drive
 * bootstrap uses: the project's `somic.runtime.json` (and its ignore file)
 * first, so the project's own `ignore` entries apply; a path the project
 * ignores is never touched; a host file whose bytes Files does not hold is
 * never touched. A host file is removed only when Files explicitly trashed its
 * path, or when it stands in the way of a Files folder and its bytes are proven
 * to be in Files (a stored version of a live row); a folder is removed only
 * when it holds nothing but empty folders. A host-only record beside the
 * project folders (never inside one: the tree travels to Files and the runtime)
 * names the Drive departure the folder was last re-seeded from.
 */

import { createHash } from "node:crypto";
import { closeSync, fchmodSync, fstatSync, futimesSync, openSync, read, write } from "node:fs";
import { constants as osConstants } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { DEV_SERVER_CONFIG_FILE } from "@/agent/dev-server-config.ts";
import {
  DIRECTORY_OPEN_FLAGS,
  directoryFdTemporaryName,
  isNonDirectoryChildAt,
  listDirectoryNamesAt,
  openDirectoryChildFd,
  openDirectoryPathAt,
  openExistingDirectoryPathAt,
  openFileForExclusiveWriteAt,
  openFileForReadAt,
  readFileAtBoundedResult,
  removeEmptyDirectoryEntryIfPresent,
  renameFileOverInDirectoryAt,
  unlinkFileAt,
  writeFileAt,
} from "@/agent/directory-fd.ts";
import { isIgnoredWorkspacePath, openCanonicalProjectWorkspaceFd } from "@/agent/workspace.ts";
import {
  hostWorkspaceIgnoreFileReader,
  loadWorkspaceIgnoreRules,
  type WorkspaceIgnoreFileReader,
} from "@/agent/workspace-ignore-rules.ts";
import { HOST_RESEED_RECORD_STORE_DIRECTORY } from "@/agent/workspace-platform-files.ts";
import { createLogger } from "@/shared/logger.ts";
import { WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX } from "@/shared/types/events.ts";
import { PathRefusedError, parseProjectDrivePath } from "./project-drive-access.ts";

const log = createLogger("host-tree-reseed");

/** A record is two short strings; anything larger is not one. */
const HOST_RESEED_RECORD_MAX_BYTES = 4 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;
/** `rmdir` errors that mean "not an empty folder": it holds entries, or it is not a folder at all. */
const KEPT_FOLDER_ERRNOS: ReadonlySet<number> = new Set([
  osConstants.errno.ENOTEMPTY,
  osConstants.errno.EEXIST,
  osConstants.errno.ENOTDIR,
]);
/** Path errors that mean "a file or a link stands where a folder must be". */
const NOT_A_FOLDER_ERRNOS: ReadonlySet<number> = new Set([osConstants.errno.ENOTDIR, osConstants.errno.ELOOP]);

/** The Drive departure (`project_drive_state.left_drive_at`) the host folder was last re-seeded from. */
export interface HostReseedRecord {
  projectId: string;
  /** ISO 8601, exactly as `Date.toISOString` prints it. */
  leftDriveAt: string;
}

/** One live Files row, as `FilesMirrorStore.listLiveRows` returns it. */
export interface HostReseedRow {
  fileId: string;
  versionId: string | null;
  path: string;
  sizeBytes: number;
  /** sha256 of the current version; null when unknown, and then the host copy is always rewritten. */
  checksum: string | null;
}

export interface HostReseedInput {
  projectId: string;
  /** The claimed canonical project folder `<artifacts>/projects/<projectId>`. */
  cwdPath: string;
  /**
   * When the project left its Drive (`project_drive_state.left_drive_at`). A host
   * `somic.runtime.json` written after it and after `configFilesChangedAt` is an
   * App-tab save Files cannot hold, and is kept. The re-seed stamps its own
   * config write with this time, so its write never reads as a save.
   */
  leftDriveAt: Date;
  /** When Files last changed or trashed `somic.runtime.json`; null when never. */
  configFilesChangedAt?: Date | null;
  rows: readonly HostReseedRow[];
  /** Live Files folders; each becomes a host folder (an empty one is kept). */
  folderPaths: readonly string[];
  /** Paths whose Files rows are all trashed. */
  trashedPaths: ReadonlySet<string>;
  /** The row's stored bytes; null when it has no stored version (nothing to write). Raced against `signal`. */
  openStoredBytes(row: HostReseedRow): Promise<ReadableStream<Uint8Array> | null>;
  /**
   * True when opening or reading the row's bytes failed because the stored
   * object is gone. That one path is then left as it is; any other failure
   * fails the re-seed, so the next turn retries it.
   */
  isMissingStoredBytes(error: unknown): boolean;
  /** The turn's signal: checked before every path, so a stopped turn stops the re-seed. */
  signal?: AbortSignal;
  /**
   * True when Files holds these bytes (sha256, lower-case hex) in a stored
   * version, current or older, of one of the project's live rows. A host file in
   * the way of a Files folder is removed only with that proof; Files may never
   * have known it.
   */
  isStoredInFiles(sha256: string): Promise<boolean>;
}

export interface HostReseedResult {
  written: number;
  removed: number;
  /**
   * Host paths of entries left in the way, reported once each: a folder holding
   * host-only files where Files has a file, or, where Files needs a folder, a
   * link, a live Files file, a non-regular entry, or a host file whose bytes
   * Files does not hold. Never the live paths behind them (see `blockedPaths`).
   */
  conflicts: string[];
  /** Live Files paths a host entry in `conflicts` kept from landing (for logs: their file ids). */
  blockedPaths: string[];
  /** Paths whose stored object is gone or whose bytes failed their checksum; the host copy is left as it is. */
  unreadable: string[];
  /** The host `somic.runtime.json` was saved after the departure, so it was kept over Files. */
  keptHostConfig: boolean;
  /** The project's ignore setting could not be applied, so no path was skipped as ignored. */
  ignoreSettingUnusable: boolean;
}

/** How many unresolved files the chat names, and how many file ids the log keeps. */
const HOST_RESEED_NAMED_PATHS = 3;
const HOST_RESEED_LOGGED_IDS = 20;

/**
 * The host folder could not be brought up to date from Files: some paths have
 * no readable stored bytes (the object is gone, or fails its checksum; version
 * objects are immutable, so neither clears on its own) or a host entry of the
 * wrong kind blocks them. The turn stops instead of running on those old host
 * copies and nothing is recorded. Another delivery could only repeat it, so it
 * is terminal on the first delivery. The message opens with the restore-failure
 * prefix, so the chat shows it. It names the first unreadable Files paths, which
 * deleting in Files (allowed off the project computer) resolves, and separately
 * the host entries in the way, which only support can clear.
 */
export class HostTreeReseedIncompleteError extends Error {
  readonly unresolvedCount: number;
  /** Files ids of the unresolved rows, bounded, for logs; never a file name. */
  readonly fileIds: string[];

  /**
   * `unreadable`: Files paths whose stored copy is gone or corrupt; deleting them
   * in Files resolves it. `conflicts`: host paths of entries in the way that
   * Studio will not remove (a folder holding host-only files, a link); those
   * need support, and the text never asks to delete a live Files file for them.
   */
  constructor(unresolved: { unreadable: readonly string[]; conflicts: readonly string[]; fileIds: readonly string[] }) {
    const { unreadable, conflicts } = unresolved;
    const sentences: string[] = [];
    if (unreadable.length > 0) {
      const one = unreadable.length === 1;
      sentences.push(
        `${one ? "this file" : "these files"} could not be brought up to date from Files, so the agent would have worked on an old copy: ${namePaths(unreadable)}. If you no longer need ${one ? "it" : "them"}, delete ${one ? "it" : "them"} in Files and send your message again${conflicts.length > 0 ? "." : "; otherwise contact support."}`,
      );
    }
    if (conflicts.length > 0) {
      sentences.push(
        unreadable.length > 0
          ? `Older files left in this project's folder on its server are also in the way at: ${namePaths(conflicts)}; contact support to clear them.`
          : `older files left in this project's folder on its server are in the way at: ${namePaths(conflicts)}. Studio only removes files it can match in Files, so contact support to clear them.`,
      );
    }
    super(`${WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX}: ${sentences.join(" ")}`);
    this.name = "HostTreeReseedIncompleteError";
    this.unresolvedCount = unreadable.length + conflicts.length;
    this.fileIds = unresolved.fileIds.slice(0, HOST_RESEED_LOGGED_IDS);
  }
}

/** The first few paths, then how many more. */
function namePaths(paths: readonly string[]): string {
  const more = paths.length > HOST_RESEED_NAMED_PATHS ? ` and ${paths.length - HOST_RESEED_NAMED_PATHS} more` : "";
  return `${paths.slice(0, HOST_RESEED_NAMED_PATHS).join(", ")}${more}`;
}

/** True when `error`, or an error in its cause chain, is a `HostTreeReseedIncompleteError`. */
export function findHostTreeReseedIncomplete(error: unknown): HostTreeReseedIncompleteError | null {
  let current = error;
  for (let depth = 0; depth < 8 && current !== null && typeof current === "object"; depth++) {
    if (current instanceof HostTreeReseedIncompleteError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** A Files path the host folder may hold: the Drive path rules, and no backslash (the host splits on it). */
function hostReseedPath(path: string): string | null {
  if (path.includes("\\")) return null;
  try {
    return parseProjectDrivePath(path);
  } catch (error) {
    if (error instanceof PathRefusedError) return null;
    throw error;
  }
}

function isNotAFolderError(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    "errno" in error &&
    typeof error.errno === "number" &&
    NOT_A_FOLDER_ERRNOS.has(error.errno)
  );
}

/** Identity of the host entry at `name` (never followed through a link), to notice a concurrent replacement. */
function hostLeafStamp(parentFd: number, name: string): string {
  const fd = openFileForReadAt(parentFd, name);
  if (fd === null) return "none";
  try {
    const stat = fstatSync(fd);
    return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  } finally {
    closeSync(fd);
  }
}

/** True when a regular host file (never followed through a link) was last written after `since`. */
function hostFileWrittenAfter(rootFd: number, path: string, since: Date): boolean {
  const fd = openFileForReadAt(rootFd, path);
  if (fd === null) return false;
  try {
    const stat = fstatSync(fd);
    return stat.isFile() && stat.mtimeMs > since.getTime();
  } finally {
    closeSync(fd);
  }
}

/** True when `name` was an empty folder and is now gone; false for anything else, left as it is. */
function removeEmptyFolder(parentFd: number, name: string): boolean {
  try {
    return removeEmptyDirectoryEntryIfPresent(parentFd, name);
  } catch (error) {
    const errno = (error as { errno?: unknown }).errno;
    if (typeof errno === "number" && KEPT_FOLDER_ERRNOS.has(errno)) return false;
    throw error;
  }
}

/** Folder nesting the empty-folder removal walks; anything deeper is kept as it is. */
const EMPTY_FOLDER_TREE_MAX_DEPTH = 64;

/** True when `name` is a folder holding nothing but folders that do the same (never followed through a link). */
function isEmptyFolderTree(parentFd: number, name: string, depth = 0): boolean {
  if (depth > EMPTY_FOLDER_TREE_MAX_DEPTH) return false;
  let folderFd: number;
  try {
    folderFd = openDirectoryChildFd(parentFd, name);
  } catch (error) {
    if (isNotAFolderError(error)) return false;
    throw error;
  }
  try {
    return listDirectoryNamesAt(folderFd).every((child) => isEmptyFolderTree(folderFd, child, depth + 1));
  } finally {
    closeSync(folderFd);
  }
}

/**
 * Removes `name` when it is a folder that holds only empty folders, bottom-up:
 * the folder a Drive-era swap left behind once its trashed files are gone. A
 * folder holding any file or link anywhere below is left entirely as it is.
 */
function removeEmptyFolderTree(parentFd: number, name: string): boolean {
  if (!isEmptyFolderTree(parentFd, name)) return false;
  let folderFd: number;
  try {
    folderFd = openDirectoryChildFd(parentFd, name);
  } catch (error) {
    // Swapped for something else since the check: a conflict, not a failed re-seed.
    if (isNotAFolderError(error)) return false;
    throw error;
  }
  try {
    for (const child of listDirectoryNamesAt(folderFd)) {
      if (!removeEmptyFolderTree(folderFd, child)) return false;
    }
  } finally {
    closeSync(folderFd);
  }
  return removeEmptyFolder(parentFd, name);
}

function splitPath(path: string): { parent: string | null; name: string } {
  const at = path.lastIndexOf("/");
  return at < 0 ? { parent: null, name: path } : { parent: path.slice(0, at), name: path.slice(at + 1) };
}

const readAt = promisify(read);
const writeAt = promisify(write);

/** Async reads, so hashing a large project folder never blocks the worker's event loop. */
async function hashFile(fd: number, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  while (true) {
    signal?.throwIfAborted();
    const { bytesRead } = await readAt(fd, chunk, 0, chunk.byteLength, null);
    if (bytesRead === 0) return hash.digest("hex");
    hash.update(chunk.subarray(0, bytesRead));
  }
}

type HostLeaf = { kind: "absent" } | { kind: "conflict" } | { kind: "file"; size: number; mode: number; fd: number };

/** What stands at `name` in `parentFd`, never following a link. The caller closes a returned file descriptor. */
function readHostLeaf(parentFd: number, name: string): HostLeaf {
  const fd = openFileForReadAt(parentFd, name);
  // Missing, or a link: the link entry itself is replaced, never followed.
  if (fd === null) return { kind: "absent" };
  const stat = fstatSync(fd);
  if (stat.isFile()) return { kind: "file", size: stat.size, mode: stat.mode & 0o777, fd };
  closeSync(fd);
  return { kind: "conflict" };
}

/**
 * Settles with `work`, or rejects with the signal's reason as soon as it aborts,
 * so a stalled read never pins a Stop. Once abandoned, `work`'s late outcome is
 * still observed: a value goes to `discard` (a stream is cancelled, never left
 * open) and a rejection is swallowed, never an unhandled rejection.
 */
function untilAborted<T>(work: Promise<T>, signal?: AbortSignal, discard?: (value: T) => void): Promise<T> {
  if (!signal) return work;
  const abandon = (): void => {
    void work.then(
      (value) => discard?.(value),
      () => undefined,
    );
  };
  if (signal.aborted) {
    abandon();
    return Promise.reject(signal.reason);
  }
  let onAbort = (): void => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      abandon();
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([work, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

const cancelStream = (stream: ReadableStream<Uint8Array> | null): void => {
  void stream?.cancel().catch(() => undefined);
};

async function streamInto(fd: number, stream: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await untilAborted(reader.read(), signal);
      if (done) return hash.digest("hex");
      hash.update(value);
      let offset = 0;
      while (offset < value.byteLength) {
        const { bytesWritten } = await writeAt(fd, value, offset, value.byteLength - offset);
        if (bytesWritten === 0) throw new Error("host re-seed write made no progress");
        offset += bytesWritten;
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
}

/** Makes the host folder match Files on every path Files owns and the project does not ignore. */
export async function reseedHostTreeFromFiles(input: HostReseedInput): Promise<HostReseedResult> {
  const live = new Map<string, HostReseedRow>();
  for (const row of input.rows) {
    const path = hostReseedPath(row.path);
    if (path) live.set(path, row);
  }
  const result: HostReseedResult = {
    written: 0,
    removed: 0,
    conflicts: [],
    blockedPaths: [],
    unreadable: [],
    keptHostConfig: false,
    ignoreSettingUnusable: false,
  };
  const rootFd = openCanonicalProjectWorkspaceFd(input.cwdPath);
  try {
    // A config save counts only if it is later than both the departure and the last Files change of that path.
    const configKeptAfter = new Date(
      Math.max(input.leftDriveAt.getTime(), input.configFilesChangedAt?.getTime() ?? Number.NEGATIVE_INFINITY),
    );
    // Files paths are unique without regard to case.
    const liveLower = new Set([...live.keys()].map((path) => path.toLowerCase()));

    /**
     * The first host entry in the way of the folder `folder`, cleared when it is
     * provably stale: a regular file (never a link or anything else) at a path no
     * live Files row claims, whose bytes Files holds in some stored version, such
     * as a file the Drive moved in place into a same-name folder (its row moved,
     * and its older version holds these bytes). A host file Files does not hold
     * may be the only copy, so it stays. Returns the path still in the way, or
     * null when nothing is.
     */
    // Many rows share a blocked folder: hash its blocker and ask Files once per run.
    const blockerOutcomes = new Map<string, Promise<string | null>>();
    const clearStaleFileInTheWay = (folder: string): Promise<string | null> => {
      let outcome = blockerOutcomes.get(folder);
      if (!outcome) {
        outcome = findAndClearStaleFile(folder);
        blockerOutcomes.set(folder, outcome);
      }
      return outcome;
    };
    const findAndClearStaleFile = async (folder: string): Promise<string | null> => {
      const segments = folder.split("/");
      for (let length = 1; length <= segments.length; length++) {
        const prefix = segments.slice(0, length).join("/");
        const { parent, name } = splitPath(prefix);
        const parentFd = openExistingDirectoryPathAt(rootFd, parent);
        if (parentFd === null) return null;
        try {
          if (!isNonDirectoryChildAt(parentFd, name)) continue;
          if (liveLower.has(prefix.toLowerCase())) return prefix;
          const leaf = readHostLeaf(parentFd, name);
          if (leaf.kind !== "file") return prefix;
          let digest: string;
          try {
            digest = await hashFile(leaf.fd, input.signal);
          } finally {
            closeSync(leaf.fd);
          }
          if (!(await input.isStoredInFiles(digest))) return prefix;
          unlinkFileAt(parentFd, name);
          result.removed += 1;
          return null;
        } finally {
          closeSync(parentFd);
        }
      }
      return null;
    };

    /**
     * Opens (creating) a host folder, clearing a provably stale file in the way;
     * null after reporting what blocks it, and the live row it kept out (`forRow`).
     */
    const openFolderPath = async (folder: string | null, forRow: string | null): Promise<number | null> => {
      for (let attempt = 0; ; attempt++) {
        try {
          return openDirectoryPathAt(rootFd, folder);
        } catch (error) {
          if (!isNotAFolderError(error) || folder === null) throw error;
          const blocker = attempt === 0 ? await clearStaleFileInTheWay(folder) : folder;
          if (blocker !== null) {
            result.conflicts.push(blocker);
            if (forRow !== null) result.blockedPaths.push(forRow);
            return null;
          }
        }
      }
    };

    const reconciled = new Set<string>();
    const reconcile = async (path: string): Promise<void> => {
      if (reconciled.has(path)) return;
      input.signal?.throwIfAborted();
      reconciled.add(path);
      // Off the Drive, Files cannot take an App-tab settings save (Files writes are
      // read-only in shared mode), so `updateProjectDevServerConfigFile` writes the
      // host copy only. A host config modified after both the departure and the last
      // Files change of that path is such a save (this re-seed dates its own config
      // write at the departure): keep it, live or trashed. Otherwise Files wins.
      if (path === DEV_SERVER_CONFIG_FILE && hostFileWrittenAfter(rootFd, path, configKeptAfter)) {
        result.keptHostConfig = true;
        return;
      }
      const row = live.get(path);
      if (row) await writeRow(row, path);
      else if (input.trashedPaths.has(path)) removeTrashed(path);
    };

    const writeRow = async (row: HostReseedRow, path: string): Promise<void> => {
      const { parent, name } = splitPath(path);
      const parentFd = await openFolderPath(parent, path);
      if (parentFd === null) return;
      try {
        const isConfig = path === DEV_SERVER_CONFIG_FILE;
        // An off-Drive App save can land while this re-seed reads Files; it is re-checked before the rename.
        const configBefore = isConfig ? hostLeafStamp(parentFd, name) : null;
        const leaf = readHostLeaf(parentFd, name);
        let keepMode = 0;
        // An empty folder where Files has a file (the Drive replaced a folder with a
        // same-name file, and its trashed children are already gone) is removed; a
        // folder holding host files Files does not know, or any other entry, stays.
        if (leaf.kind === "conflict" && !removeEmptyFolderTree(parentFd, name)) {
          result.conflicts.push(path);
          result.blockedPaths.push(path);
          return;
        }
        if (leaf.kind === "file") {
          try {
            keepMode = leaf.mode;
            if (
              row.checksum &&
              leaf.size === row.sizeBytes &&
              (await hashFile(leaf.fd, input.signal)) === row.checksum.toLowerCase()
            ) {
              return;
            }
          } finally {
            closeSync(leaf.fd);
          }
        }
        // The temp file exists before the stream does, so a local failure never strands a storage read.
        const temporaryName = directoryFdTemporaryName("write");
        let fd: number | null = openFileForExclusiveWriteAt(parentFd, temporaryName);
        let published = false;
        try {
          // A row with no stored version has nothing to write. A missing object or bytes
          // that fail their checksum are reported as unreadable (the caller does not
          // record the re-seed); any other storage failure throws.
          let digest: string | null;
          try {
            input.signal?.throwIfAborted();
            const stream = await untilAborted(input.openStoredBytes(row), input.signal, cancelStream);
            if (!stream) return;
            digest = await streamInto(fd, stream, input.signal);
          } catch (error) {
            if (!input.isMissingStoredBytes(error)) throw error;
            digest = null;
          }
          if (digest === null || (row.checksum && digest !== row.checksum.toLowerCase())) {
            result.unreadable.push(path);
            return;
          }
          // Keep the replaced file's executable bits; read/write stay owner-only like every seeded file.
          if (keepMode & 0o111) fchmodSync(fd, 0o600 | (keepMode & 0o111));
          // The re-seed's own config write is dated at the departure, so it never reads as an App save.
          if (isConfig) futimesSync(fd, new Date(), input.leftDriveAt);
          closeSync(fd);
          fd = null;
          if (isConfig && hostLeafStamp(parentFd, name) !== configBefore) {
            result.keptHostConfig = true;
            return;
          }
          renameFileOverInDirectoryAt(parentFd, temporaryName, name);
          published = true;
          result.written += 1;
        } finally {
          if (fd !== null) closeSync(fd);
          if (!published) {
            try {
              unlinkFileAt(parentFd, temporaryName);
            } catch {}
          }
        }
      } finally {
        closeSync(parentFd);
      }
    };

    const removeTrashed = (path: string): void => {
      const { parent, name } = splitPath(path);
      let parentFd: number | null;
      try {
        parentFd = openExistingDirectoryPathAt(rootFd, parent);
      } catch (error) {
        // A file or link where the folder was: nothing of the trashed path is there.
        if (isNotAFolderError(error)) return;
        throw error;
      }
      if (parentFd === null) return;
      try {
        // A file or a link (as an entry, never followed) goes; a folder stays.
        if (!isNonDirectoryChildAt(parentFd, name)) return;
        unlinkFileAt(parentFd, name);
        result.removed += 1;
      } finally {
        closeSync(parentFd);
      }
    };

    // The config and the ignore file it names come from Files before they are
    // read, so the project's current ignore entries decide everything else.
    const hostRead = hostWorkspaceIgnoreFileReader(rootFd);
    let settingReadError: unknown = null;
    const read: WorkspaceIgnoreFileReader = async (relPath, maxBytes) => {
      const path = hostReseedPath(relPath);
      if (path) {
        try {
          await reconcile(path);
        } catch (error) {
          // The loader turns a throwing reader into "unreadable"; this failure must fail the re-seed.
          settingReadError ??= error;
          throw error;
        }
      }
      return hostRead(relPath, maxBytes);
    };
    const setting = await loadWorkspaceIgnoreRules(read);
    if (settingReadError) throw settingReadError;
    if (setting.warnings.length > 0) {
      log.warn(`${DEV_SERVER_CONFIG_FILE} ignore entries were not applied`, {
        project_id: input.projectId,
        warnings: setting.warnings,
      });
    }
    // A setting that cannot be applied skips nothing. Unlike the Drive bootstrap,
    // Files still wins: the host folder is known stale, and keeping its bytes
    // would hand the turn the very copy this re-seed exists to replace.
    result.ignoreSettingUnusable = !setting.usable;
    const ignored = (path: string, isDirectory = false) => isIgnoredWorkspacePath(path, setting.rules, isDirectory);

    // Trashed paths go first, so a file the Drive replaced with a same-name folder,
    // or the children of a folder it replaced with a same-name file, are out of
    // the way before folders are made and live files land.
    // Files paths are unique without regard to case: a trashed path that differs
    // from a live one only in case names the same file on a case-insensitive disk.
    for (const trashed of input.trashedPaths) {
      const path = hostReseedPath(trashed);
      if (path && !liveLower.has(path.toLowerCase()) && !ignored(path)) await reconcile(path);
    }
    for (const folder of input.folderPaths) {
      const path = hostReseedPath(folder);
      if (!path || ignored(path, true)) continue;
      const folderFd = await openFolderPath(path, null);
      if (folderFd !== null) closeSync(folderFd);
    }
    for (const path of live.keys()) {
      if (!ignored(path)) await reconcile(path);
    }
    // One blocking entry can stand in the way of many paths; report it once.
    result.conflicts = [...new Set(result.conflicts)];
    result.blockedPaths = [...new Set(result.blockedPaths)];
    return result;
  } finally {
    closeSync(rootFd);
  }
}

/** `<artifacts>/.somic-host-reseed/<projectId>.json`, from the claimed canonical project folder only. */
function hostReseedRecordLocation(cwdPath: string, projectId: string): { artifactsRoot: string; relativePath: string } {
  const root = resolve(cwdPath);
  const parent = dirname(root);
  if (basename(parent) !== "projects" || basename(root) !== projectId) {
    throw new Error("a host re-seed record belongs to a canonical project folder");
  }
  return { artifactsRoot: dirname(parent), relativePath: `${HOST_RESEED_RECORD_STORE_DIRECTORY}/${projectId}.json` };
}

/** Strict: exactly `projectId` and `leftDriveAt`, both non-empty strings, the date in `toISOString` form. */
export function parseHostReseedRecord(raw: Uint8Array): HostReseedRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (Object.keys(value).sort().join(",") !== "leftDriveAt,projectId") return null;
  const { projectId, leftDriveAt } = value as Record<string, unknown>;
  if (typeof projectId !== "string" || projectId.length === 0 || typeof leftDriveAt !== "string") return null;
  const at = new Date(leftDriveAt);
  if (Number.isNaN(at.getTime()) || at.toISOString() !== leftDriveAt) return null;
  return { projectId, leftDriveAt };
}

/** The project's record, or null when it is absent, unreadable, invalid, or names another project. */
export function readHostReseedRecord(cwdPath: string, projectId: string): HostReseedRecord | null {
  const location = hostReseedRecordLocation(cwdPath, projectId);
  let rootFd: number | null = null;
  try {
    rootFd = openSync(location.artifactsRoot, DIRECTORY_OPEN_FLAGS);
    const read = readFileAtBoundedResult(rootFd, location.relativePath, HOST_RESEED_RECORD_MAX_BYTES);
    if (read.kind !== "data") return null;
    const record = parseHostReseedRecord(read.data);
    return record?.projectId === projectId ? record : null;
  } catch {
    return null;
  } finally {
    if (rootFd !== null) closeSync(rootFd);
  }
}

/** Atomically replaces the project's record; throws when it cannot be written. */
export function writeHostReseedRecord(cwdPath: string, record: HostReseedRecord): void {
  const location = hostReseedRecordLocation(cwdPath, record.projectId);
  const contents = Buffer.from(`${JSON.stringify({ projectId: record.projectId, leftDriveAt: record.leftDriveAt })}\n`);
  if (!parseHostReseedRecord(contents)) throw new Error("the host re-seed record is invalid");
  const rootFd = openSync(location.artifactsRoot, DIRECTORY_OPEN_FLAGS);
  try {
    writeFileAt(rootFd, location.relativePath, contents);
  } finally {
    closeSync(rootFd);
  }
}
