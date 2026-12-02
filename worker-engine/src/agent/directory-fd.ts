import { dlopen, FFIType, type Pointer, ptr, read } from "bun:ffi";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, readSync, writeSync } from "node:fs";

const RENAME_NOREPLACE = 1;
const RENAME_EXCL = 4;
const ENOENT = 2;
/** No such device or address: what Linux answers for opening a socket. */
const ENXIO = 6;
const EACCES = 13;
const EEXIST = 17;
const ENOTDIR = 20;
const LINUX_ELOOP = 40;
const DARWIN_ELOOP = 62;
const DARWIN_AT_REMOVEDIR = 0x80;
const LINUX_AT_REMOVEDIR = 0x200;
const DARWIN_DIRENT_NAME_OFFSET = 21;
const LINUX_DIRENT_NAME_OFFSET = 19;
const DARWIN_DIRENT_NAME_MAX_BYTES = 1_024;
const LINUX_DIRENT_NAME_MAX_BYTES = 256;
/** Room for one `struct dirent`: 280 bytes on Linux, 1,048 on macOS. */
const DIRECTORY_ENTRY_BUFFER_BYTES = 2_048;
const MAX_DIRECTORY_CLEAR_PASSES = 32;
const LINUX_RENAMEAT2_SYSCALL: Partial<Record<NodeJS.Architecture, number>> = {
  arm64: 276,
  x64: 316,
};

export const DIRECTORY_OPEN_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

export interface DirectoryIdentity {
  dev: number | bigint;
  ino: number | bigint;
}

interface NativeDirectoryApi {
  fdopendir(fd: number): Pointer | null;
  /** readdir_r(3): 0 with `*result` = entry or NULL at the end; otherwise the error number itself. */
  readdirR(directory: Pointer, entry: Pointer, result: Pointer): number;
  closedir(directory: Pointer): number;
  openat(parentFd: number, path: Pointer, flags: number, mode: number): number;
  mkdirat(parentFd: number, path: Pointer, mode: number): number;
  unlinkat(parentFd: number, path: Pointer, flags: number): number;
  renameat(sourceParentFd: number, source: Pointer, targetParentFd: number, target: Pointer): number;
  renameExclusive(
    sourceParentFd: number,
    source: Pointer,
    targetParentFd: number,
    target: Pointer,
    flags: number,
  ): number;
  errno(): Pointer;
}

let nativeApi: NativeDirectoryApi | null = null;

/**
 * Opens a child relative to an already-open directory and compares kernel
 * identities. Path swaps above either directory cannot redirect this check.
 */
const DIRECTORY_FD_TEMPORARY_NAME =
  /^\.somic-(?:write|restore|remove)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

/** Name of a short-lived sibling file used to swap or remove a file in place. */
export function directoryFdTemporaryName(kind: "write" | "restore" | "remove"): string {
  return `.somic-${kind}-${randomUUID()}.tmp`;
}

/**
 * True for the short-lived sibling files this module creates while it swaps or
 * removes a file. They exist for microseconds and are never project data, but
 * a watcher on a shared project folder can still see another chat's.
 */
export function isDirectoryFdTemporaryName(fileName: string): boolean {
  return DIRECTORY_FD_TEMPORARY_NAME.test(fileName);
}

export function assertDirectoryChildBinding(parentFd: number, childName: string, expected: DirectoryIdentity): void {
  const api = loadNativeDirectoryApi();
  const child = nativeString(childName);
  const childFd = api.openat(parentFd, ptr(child), DIRECTORY_OPEN_FLAGS, 0);
  if (childFd < 0) {
    throw new Error("chat context parent changed during initialization", {
      cause: nativeDirectoryError("openat", currentErrno(api)),
    });
  }
  try {
    const current = fstatSync(childFd);
    if (current.dev !== expected.dev || current.ino !== expected.ino) {
      throw new Error("chat context parent changed during initialization");
    }
  } finally {
    closeSync(childFd);
  }
}

export function isDirectoryChildBound(parentFd: number, childName: string, expected: DirectoryIdentity): boolean {
  const api = loadNativeDirectoryApi();
  const child = nativeString(childName);
  const childFd = api.openat(parentFd, ptr(child), DIRECTORY_OPEN_FLAGS, 0);
  if (childFd < 0) {
    const errno = currentErrno(api);
    if (errno === ENOENT || isNonDirectoryOpenError(errno) || isNonDirectoryChildAt(parentFd, childName)) return false;
    throw nativeDirectoryError("check directory child binding", errno);
  }
  try {
    const current = fstatSync(childFd);
    return current.dev === expected.dev && current.ino === expected.ino;
  } finally {
    closeSync(childFd);
  }
}

/**
 * Opens a directory through an already-open parent without following a
 * symlink. The caller owns the returned descriptor and must close it.
 */
export function openDirectoryChildFd(parentFd: number, childName: string): number {
  const api = loadNativeDirectoryApi();
  const child = nativeString(childName);
  const childFd = api.openat(parentFd, ptr(child), DIRECTORY_OPEN_FLAGS, 0);
  if (childFd < 0) throw nativeDirectoryError("open directory child", currentErrno(api));
  return childFd;
}

/**
 * Creates a new directory through an already-open parent and opens it without
 * following a symlink. Any existing entry under that name is refused, so the
 * caller knows it made this directory. The caller owns the returned descriptor.
 */
export function createDirectoryChildExclusiveFd(parentFd: number, childName: string): number {
  const api = loadNativeDirectoryApi();
  const child = nativeString(childName);
  if (api.mkdirat(parentFd, ptr(child), 0o700) < 0) {
    throw nativeDirectoryError("create directory child exclusively", currentErrno(api));
  }
  const childFd = api.openat(parentFd, ptr(child), DIRECTORY_OPEN_FLAGS, 0);
  if (childFd < 0) {
    const error = nativeDirectoryError("open created directory child", currentErrno(api));
    // Best effort: the directory this call just made is still empty.
    api.unlinkat(parentFd, ptr(child), removedirFlag());
    throw error;
  }
  return childFd;
}

/**
 * Opens a directory child that was already observed during enumeration.
 * A missing entry is an incomplete snapshot and remains an error; a present
 * non-directory entry returns null so the caller can inspect it as a file.
 */
export function openEnumeratedDirectoryChildFd(parentFd: number, childName: string): number | null {
  const api = loadNativeDirectoryApi();
  const child = nativeString(childName);
  const childFd = api.openat(parentFd, ptr(child), DIRECTORY_OPEN_FLAGS, 0);
  if (childFd >= 0) return childFd;
  const errno = currentErrno(api);
  if (isNonDirectoryOpenError(errno) || isNonDirectoryChildAt(parentFd, childName)) return null;
  throw nativeDirectoryError("open enumerated directory child", errno);
}

export interface DirectoryBoundRegularFileStat {
  size: number;
  mtimeMs: number;
  mode: number;
  dev: number | bigint;
  ino: number | bigint;
}

/**
 * Stats a leaf that was already observed during enumeration. A missing entry
 * is an incomplete snapshot and remains an error; non-regular entries return
 * null without following them.
 */
export function statEnumeratedRegularFileAt(parentFd: number, childName: string): DirectoryBoundRegularFileStat | null {
  const api = loadNativeDirectoryApi();
  const child = nativeString(childName);
  const fileFd = api.openat(parentFd, ptr(child), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW, 0);
  if (fileFd < 0) {
    const errno = currentErrno(api);
    if (isNonDirectoryOpenError(errno)) return null;
    throw nativeDirectoryError("open enumerated file for stat", errno);
  }
  try {
    const metadata = fstatSync(fileFd);
    return metadata.isFile()
      ? {
          size: metadata.size,
          mtimeMs: metadata.mtimeMs,
          mode: metadata.mode & 0o777,
          dev: metadata.dev,
          ino: metadata.ino,
        }
      : null;
  } finally {
    closeSync(fileFd);
  }
}

/**
 * Opens for reading, without following a link, a leaf that was already observed
 * during enumeration, by its one name in `parentFd`: the name is never split, so
 * an entry named `a\b` is that entry, not `a/b`. Null when the entry is gone, a
 * link, or something that cannot be opened for reading by its nature (a socket:
 * ENXIO). The caller owns the descriptor and checks its type: a FIFO or a
 * device opens (non-blocking) and is not a regular file.
 */
export function openEnumeratedFileForReadAt(parentFd: number, childName: string): number | null {
  const api = loadNativeDirectoryApi();
  const child = nativeString(childName);
  const fileFd = api.openat(parentFd, ptr(child), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW, 0);
  if (fileFd >= 0) return fileFd;
  const errno = currentErrno(api);
  if (errno === ENOENT || errno === ENXIO || isNonDirectoryOpenError(errno)) return null;
  throw nativeDirectoryError("open enumerated file for read", errno);
}

/**
 * Visits names from the retained directory inode, never from its pathname.
 * A visitor error aborts the native directory scan immediately, which lets
 * bounded callers reject oversized directories without first materializing
 * every entry.
 */
export function forEachDirectoryNameAt(directoryFd: number, visit: (name: string) => void): void {
  const listing = openDirectoryNameStreamAt(directoryFd);
  try {
    for (let name = listing.next(); name !== null; name = listing.next()) visit(name);
  } catch (error) {
    listing.abandon();
    throw error;
  }
  listing.close();
}

/** One listing of a retained directory, read a name at a time. It owns one descriptor until closed. */
export interface DirectoryNameStream {
  /** The listing's own descriptor of the directory: the parent for `*At` calls on its entries, never for a read. */
  readonly fd: number;
  /** The next name (never `.` or `..`), null at the end. */
  next(): string | null;
  close(): void;
  /** Closes without reporting a close failure, for a caller already unwinding with its own error. */
  abandon(): void;
}

/**
 * Opens a listing of the retained directory inode, never of its pathname, that
 * yields names as the caller asks for them, so a walk can descend between two
 * names while holding this one descriptor instead of a whole materialized listing.
 */
export function openDirectoryNameStreamAt(directoryFd: number): DirectoryNameStream {
  const api = loadNativeDirectoryApi();
  const dot = nativeString(".");
  const scanFd = api.openat(directoryFd, ptr(dot), DIRECTORY_OPEN_FLAGS, 0);
  if (scanFd < 0) throw nativeDirectoryError("open retained directory for listing", currentErrno(api));
  const directory = api.fdopendir(scanFd);
  if (!directory) {
    const errno = currentErrno(api);
    closeSync(scanFd);
    throw nativeDirectoryError("open retained directory stream", errno);
  }
  const readEntry = directoryEntryReader(api, directory);
  let open = true;
  const closeDirectory = (): number => {
    if (!open) return 0;
    open = false;
    return api.closedir(directory) < 0 ? currentErrno(api) : 0;
  };
  return {
    fd: scanFd,
    next() {
      if (!open) throw new Error("directory listing is closed");
      while (true) {
        const entry = readEntry("read retained directory stream");
        if (!entry) return null;
        const name = readDirectoryEntryName(entry);
        if (!isDotDirectoryEntry(name)) return name.subarray(0, -1).toString("utf8");
      }
    },
    close() {
      const errno = closeDirectory();
      if (errno !== 0) throw nativeDirectoryError("close retained directory stream", errno);
    },
    abandon() {
      closeDirectory();
    },
  };
}

const DIRECTORY_HAS_ANY_ENTRY = new Error("directory has at least one entry");

/** Reports occupancy without materializing or scanning beyond the first entry. */
export function directoryHasAnyEntryAt(directoryFd: number): boolean {
  try {
    forEachDirectoryNameAt(directoryFd, () => {
      throw DIRECTORY_HAS_ANY_ENTRY;
    });
    return false;
  } catch (error) {
    if (error === DIRECTORY_HAS_ANY_ENTRY) return true;
    throw error;
  }
}

/** Lists names from the retained directory inode, never from its pathname. */
export function listDirectoryNamesAt(directoryFd: number): string[] {
  const names: string[] = [];
  forEachDirectoryNameAt(directoryFd, (name) => names.push(name));
  return names.sort((a, b) => a.localeCompare(b));
}

/** Creates a relative directory tree without resolving any ancestor by path. */
export function ensureDirectoryPathAt(rootFd: number, relativePath: string): void {
  const directoryFd = openDirectoryPathFd(rootFd, safeRelativePathSegments(relativePath));
  closeSync(directoryFd);
}

/**
 * Opens (and creates when needed) one directory path below a retained root.
 * The caller owns the returned descriptor. Null selects the retained root.
 */
export function openDirectoryPathAt(rootFd: number, relativePath: string | null): number {
  return openDirectoryPathFd(rootFd, relativePath === null ? [] : safeRelativePathSegments(relativePath));
}

/**
 * Opens an existing directory path below a retained root without creating
 * missing entries. The caller owns the returned descriptor.
 */
export function openExistingDirectoryPathAt(rootFd: number, relativePath: string | null): number | null {
  return openExistingDirectoryPathFd(rootFd, relativePath === null ? [] : safeRelativePathSegments(relativePath));
}

/** Writes one new file below a retained root without following path entries. */
export function writeFileExclusiveAt(rootFd: number, relativePath: string, data: string | Uint8Array): void {
  const segments = safeRelativePathSegments(relativePath);
  const fileName = segments.pop();
  if (!fileName) throw new Error("directory-fd file write requires a file name");
  const parentFd = openDirectoryPathFd(rootFd, segments);
  try {
    writeFileExclusiveInParent(parentFd, fileName, data);
  } finally {
    closeSync(parentFd);
  }
}

/**
 * Atomically replaces one file below a retained root without opening the old
 * leaf. A planted symlink or hardlink is replaced as a directory entry; its
 * target is never truncated or written.
 */
export function writeFileAt(rootFd: number, relativePath: string, data: string | Uint8Array): void {
  const segments = safeRelativePathSegments(relativePath);
  const fileName = segments.pop();
  if (!fileName) throw new Error("directory-fd file write requires a file name");
  const parentFd = openDirectoryPathFd(rootFd, segments);
  try {
    writeFileInDirectoryAt(parentFd, fileName, data);
  } finally {
    closeSync(parentFd);
  }
}

/**
 * Atomically replaces one leaf through an already-retained parent descriptor.
 * The returned metadata belongs to the exact temporary inode that was renamed
 * into place, so pathname replacement cannot redirect response bookkeeping.
 */
export function writeFileInDirectoryAt(
  parentFd: number,
  fileName: string,
  data: string | Uint8Array,
): DirectoryBoundRegularFileStat {
  const temporaryName = directoryFdTemporaryName("write");
  let temporaryExists = false;
  try {
    const metadata = writeFileExclusiveInParent(parentFd, temporaryName, data);
    temporaryExists = true;
    renameFileOverInDirectoryAt(parentFd, temporaryName, fileName);
    temporaryExists = false;
    return metadata;
  } finally {
    if (temporaryExists) {
      const api = loadNativeDirectoryApi();
      const temporary = nativeString(temporaryName);
      api.unlinkat(parentFd, ptr(temporary), 0);
    }
  }
}

/**
 * Creates one leaf through an already-retained parent descriptor and fails
 * with `EEXIST` when the visible name already exists. The bytes are written to
 * a sibling temp file first and published with a no-replace rename, so a
 * reader never sees a half-written file and a failed write (e.g. ENOSPC)
 * leaves nothing under the final name. The returned identity belongs to the
 * exact inode created by this call.
 */
export function writeFileExclusiveInDirectoryAt(
  parentFd: number,
  fileName: string,
  data: string | Uint8Array,
): DirectoryBoundRegularFileStat {
  const temporaryName = directoryFdTemporaryName("write");
  let published = false;
  try {
    const metadata = writeFileExclusiveInParent(parentFd, temporaryName, data);
    renameFileExclusiveInDirectoryAt(parentFd, temporaryName, fileName);
    published = true;
    return metadata;
  } finally {
    // Also covers a write that failed after the temp file was created; an
    // unlink of a temp that was never created is a harmless ENOENT.
    if (!published) {
      const api = loadNativeDirectoryApi();
      api.unlinkat(parentFd, ptr(nativeString(temporaryName)), 0);
    }
  }
}

export type DirectoryBoundedReadResult =
  | { kind: "data"; data: Buffer; identity: DirectoryIdentity; mode: number }
  | { kind: "absent" }
  // `size` is present only when the leaf's own stat exceeded the cap. A file
  // that grew past the cap mid-read has no stable size to report.
  | { kind: "untrusted"; reason: "unsafe" | "oversized"; size?: number };

/**
 * Reads one bounded regular file below a retained root without following
 * parent or leaf symlinks. Missing, non-regular, symlinked, hardlinked,
 * already-unlinked, and oversized leaves are untrusted cache misses.
 */
export function readFileAtBounded(rootFd: number, relativePath: string, maxBytes: number): Buffer | null {
  const result = readFileAtBoundedResult(rootFd, relativePath, maxBytes);
  return result.kind === "data" ? result.data : null;
}

/**
 * Opens one regular-file candidate below a retained root without following
 * parent or leaf symlinks. The caller owns the returned descriptor.
 */
export function openFileForReadAt(rootFd: number, relativePath: string): number | null {
  const segments = safeRelativePathSegments(relativePath);
  const fileName = segments.pop();
  if (!fileName) throw new Error("directory-fd file read requires a file name");
  let parentFd: number | null;
  try {
    parentFd = openExistingDirectoryPathFd(rootFd, segments);
  } catch (error) {
    const errno =
      error && typeof error === "object" && "errno" in error && typeof error.errno === "number" ? error.errno : null;
    if (errno !== null && isNonDirectoryOpenError(errno)) return null;
    throw error;
  }
  if (parentFd === null) return null;
  try {
    const api = loadNativeDirectoryApi();
    const file = nativeString(fileName);
    const fileFd = api.openat(parentFd, ptr(file), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW, 0);
    if (fileFd >= 0) return fileFd;
    const errno = currentErrno(api);
    if (errno === ENOENT || isNonDirectoryOpenError(errno)) return null;
    throw nativeDirectoryError("open directory-bound file for read", errno);
  } finally {
    closeSync(parentFd);
  }
}

/**
 * Creates one regular file below a retained root for bounded streaming writes.
 * The leaf must be absent and every ancestor is opened without following
 * symlinks. The caller owns the returned descriptor.
 */
export function openFileForExclusiveWriteAt(rootFd: number, relativePath: string): number {
  const segments = safeRelativePathSegments(relativePath);
  const fileName = segments.pop();
  if (!fileName) throw new Error("directory-fd file write requires a file name");
  const parentFd = openDirectoryPathFd(rootFd, segments);
  try {
    return openFileForExclusiveWriteInParent(parentFd, fileName);
  } finally {
    closeSync(parentFd);
  }
}

/**
 * Atomically moves one leaf over another name in the same retained parent. A
 * symlink or hardlink at the target is replaced as a directory entry; its
 * target is never opened or written.
 */
export function renameFileOverInDirectoryAt(parentFd: number, sourceName: string, targetName: string): void {
  const api = loadNativeDirectoryApi();
  const source = nativeString(sourceName);
  const target = nativeString(targetName);
  if (api.renameat(parentFd, ptr(source), parentFd, ptr(target)) !== 0) {
    throw nativeDirectoryError("replace directory-bound file", currentErrno(api));
  }
}

/** Atomically publishes one existing leaf under a new, still-absent name. */
export function renameFileExclusiveInDirectoryAt(parentFd: number, sourceName: string, targetName: string): void {
  const api = loadNativeDirectoryApi();
  const source = nativeString(sourceName);
  const target = nativeString(targetName);
  if (api.renameExclusive(parentFd, ptr(source), parentFd, ptr(target), exclusiveRenameFlag()) !== 0) {
    throw nativeDirectoryError("publish directory-bound file", currentErrno(api));
  }
}

/**
 * Publishes a verified streaming inode without trusting the source pathname
 * between close and rename. The retained source descriptor and the published
 * target must both remain the same single-link regular file with the expected
 * digest.
 */
export function renameFileExclusiveInDirectoryIfBound(
  parentFd: number,
  sourceName: string,
  targetName: string,
  expected: DirectoryIdentity,
  expectedSha256: string,
): DirectoryBoundRegularFileStat {
  const sourceFd = openFileForReadAt(parentFd, sourceName);
  if (sourceFd === null) throw new Error("directory-bound publish source is missing");
  try {
    const before = fstatSync(sourceFd);
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      before.dev !== expected.dev ||
      before.ino !== expected.ino ||
      hashFileDescriptor(sourceFd) !== expectedSha256
    ) {
      throw new Error("directory-bound publish source changed before rename");
    }
    renameFileExclusiveInDirectoryAt(parentFd, sourceName, targetName);
    const targetFd = openFileForReadAt(parentFd, targetName);
    if (targetFd === null) throw new Error("directory-bound published target is missing");
    let published: DirectoryBoundRegularFileStat;
    let publishedHash: string;
    try {
      const after = fstatSync(targetFd);
      publishedHash = hashFileDescriptor(targetFd);
      published = {
        size: after.size,
        mtimeMs: after.mtimeMs,
        mode: after.mode & 0o777,
        dev: after.dev,
        ino: after.ino,
      };
      if (
        !after.isFile() ||
        after.nlink !== 1 ||
        after.dev !== expected.dev ||
        after.ino !== expected.ino ||
        publishedHash !== expectedSha256
      ) {
        // Removed below after closing the descriptor.
      } else {
        return published;
      }
    } finally {
      closeSync(targetFd);
    }
    // A concurrent canonical writer may have replaced the just-published leaf
    // before verification. Cleanup remains bound to our original inode/digest;
    // never remove the replacement we happened to observe.
    removeFileInDirectoryIfBoundToHash(parentFd, targetName, expected, expectedSha256);
    throw new Error("directory-bound published target changed during rename");
  } finally {
    closeSync(sourceFd);
  }
}

/**
 * Retains the absence-vs-untrusted distinction for callers whose fallback
 * policy must differ when a provider plants an invalid manifest entry.
 */
export function readFileAtBoundedResult(
  rootFd: number,
  relativePath: string,
  maxBytes: number,
): DirectoryBoundedReadResult {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new Error("directory-fd bounded read requires a non-negative safe integer limit");
  }
  const segments = safeRelativePathSegments(relativePath);
  const fileName = segments.pop();
  if (!fileName) throw new Error("directory-fd file read requires a file name");
  const parentFd = openExistingDirectoryPathFd(rootFd, segments);
  if (parentFd === null) return { kind: "absent" };
  let fileFd: number | null = null;
  try {
    const api = loadNativeDirectoryApi();
    const file = nativeString(fileName);
    fileFd = api.openat(parentFd, ptr(file), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW, 0);
    if (fileFd < 0) {
      const errno = currentErrno(api);
      fileFd = null;
      if (errno === ENOENT) return { kind: "absent" };
      if (isNonDirectoryOpenError(errno)) return { kind: "untrusted", reason: "unsafe" };
      throw nativeDirectoryError("open directory-bound file for read", errno);
    }
    const stat = fstatSync(fileFd);
    // Exactly one link: another name is an alias, and none means the file was removed after the open.
    if (!stat.isFile() || stat.nlink !== 1) return { kind: "untrusted", reason: "unsafe" };
    if (stat.size > maxBytes) return { kind: "untrusted", reason: "oversized", size: stat.size };

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (true) {
      const remainingWithOverflowByte = maxBytes - totalBytes + 1;
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, remainingWithOverflowByte));
      const bytesRead = readSync(fileFd, chunk, 0, chunk.byteLength, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) return { kind: "untrusted", reason: "oversized" };
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return {
      kind: "data",
      data: Buffer.concat(chunks, totalBytes),
      identity: { dev: stat.dev, ino: stat.ino },
      mode: stat.mode & 0o777,
    };
  } finally {
    if (fileFd !== null) closeSync(fileFd);
    closeSync(parentFd);
  }
}

/**
 * Removes one file entry below a retained root. A leaf symlink is unlinked as
 * an entry, never followed. Missing paths are already invalidated.
 */
export function unlinkFileAt(rootFd: number, relativePath: string): boolean {
  const segments = safeRelativePathSegments(relativePath);
  const fileName = segments.pop();
  if (!fileName) throw new Error("directory-fd file unlink requires a file name");
  const parentFd = openExistingDirectoryPathFd(rootFd, segments);
  if (parentFd === null) return true;
  try {
    const api = loadNativeDirectoryApi();
    const file = nativeString(fileName);
    const result = api.unlinkat(parentFd, ptr(file), 0);
    if (result === 0) return true;
    const errno = currentErrno(api);
    if (errno === ENOENT) return true;
    throw nativeDirectoryError("unlink directory-bound file", errno);
  } finally {
    closeSync(parentFd);
  }
}

/**
 * Unlinks one non-directory entry named exactly as its directory listed it,
 * never parsed as a path (a name may hold a backslash). A link is removed as a
 * name, its target untouched; an absent entry is already gone.
 */
export function unlinkEnumeratedChildAt(parentFd: number, childName: string): void {
  const api = loadNativeDirectoryApi();
  const child = nativeString(childName);
  if (api.unlinkat(parentFd, ptr(child), 0) === 0) return;
  const errno = currentErrno(api);
  if (errno !== ENOENT) throw nativeDirectoryError("unlink enumerated child", errno);
}

/**
 * Preserves only authoritative executable bits on a descriptor-bound regular
 * single-link file. Read/write permissions stay owner-only and neither parent
 * nor leaf symlinks can redirect the chmod.
 */
export function setFileExecutableModeAt(rootFd: number, relativePath: string, sourceMode: number): number {
  if (!Number.isInteger(sourceMode) || sourceMode < 0 || sourceMode > 0o777) {
    throw new Error("directory-fd executable mode must be bounded POSIX mode bits");
  }
  const fileFd = openFileForReadAt(rootFd, relativePath);
  if (fileFd === null) throw new Error("directory-fd executable mode target is missing or unsafe");
  try {
    const metadata = fstatSync(fileFd);
    if (!metadata.isFile() || metadata.nlink !== 1) {
      throw new Error("directory-fd executable mode target is not a trusted single-link file");
    }
    const mode = 0o600 | (sourceMode & 0o111);
    fchmodSync(fileFd, mode);
    return mode;
  } finally {
    closeSync(fileFd);
  }
}

/**
 * Removes or replaces a leaf only while it still has the expected identity and
 * bytes. The leaf is moved under the retained parent and verified again before
 * mutation, so a concurrent replacement is restored rather than overwritten.
 */
export function replaceFileInDirectoryIfBound(
  parentFd: number,
  fileName: string,
  expected: DirectoryIdentity,
  expectedBytes: Uint8Array,
  replacement: string | Uint8Array | null,
): boolean {
  replaceFileInDirectoryIfBoundInternal(parentFd, fileName, expected, expectedBytes, replacement);
  return true;
}

/**
 * Removes one leaf only while it still has the expected inode identity and
 * SHA-256 digest. This is the streaming-write counterpart to
 * `replaceFileInDirectoryIfBound`: callers do not need to retain large file
 * bytes merely to compensate a failed transaction.
 */
export function removeFileInDirectoryIfBoundToHash(
  parentFd: number,
  fileName: string,
  expected: DirectoryIdentity,
  expectedSha256: string,
): boolean {
  const api = loadNativeDirectoryApi();
  const file = nativeString(fileName);
  const quarantineName = directoryFdTemporaryName("remove");
  const quarantine = nativeString(quarantineName);
  if (api.renameat(parentFd, ptr(file), parentFd, ptr(quarantine)) !== 0) {
    const errno = currentErrno(api);
    if (errno === ENOENT) return false;
    throw nativeDirectoryError("quarantine hash-bound file", errno);
  }
  let quarantineExists = true;
  const restoreQuarantine = () => {
    const restored = api.renameExclusive(parentFd, ptr(quarantine), parentFd, ptr(file), exclusiveRenameFlag());
    if (restored !== 0) throw nativeDirectoryError("restore hash-bound file", currentErrno(api));
    quarantineExists = false;
  };
  try {
    const quarantineFd = api.openat(
      parentFd,
      ptr(quarantine),
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
      0,
    );
    if (quarantineFd < 0) {
      restoreQuarantine();
      return false;
    }
    let matches = false;
    try {
      const observed = fstatSync(quarantineFd);
      matches =
        observed.isFile() &&
        observed.nlink === 1 &&
        observed.dev === expected.dev &&
        observed.ino === expected.ino &&
        hashFileDescriptor(quarantineFd) === expectedSha256;
    } finally {
      closeSync(quarantineFd);
    }
    if (!matches) {
      restoreQuarantine();
      return false;
    }
    if (api.unlinkat(parentFd, ptr(quarantine), 0) !== 0) {
      throw nativeDirectoryError("remove hash-bound file", currentErrno(api));
    }
    quarantineExists = false;
    return true;
  } catch (error) {
    if (quarantineExists) restoreQuarantine();
    throw error;
  }
}

/**
 * Replaces a snapshot-bound leaf and returns the identity of the exact
 * replacement inode. Callers can use that identity for transactional rollback
 * without reopening a concurrently replaceable pathname.
 */
export function replaceFileInDirectoryIfBoundWithIdentity(
  parentFd: number,
  fileName: string,
  expected: DirectoryIdentity,
  expectedBytes: Uint8Array,
  replacement: string | Uint8Array,
  options: ReplaceIfBoundOptions = {},
): DirectoryBoundRegularFileStat {
  const replacementIdentity = replaceFileInDirectoryIfBoundInternal(
    parentFd,
    fileName,
    expected,
    expectedBytes,
    replacement,
    options,
  );
  if (!replacementIdentity) throw new Error("directory-bound replacement identity is unavailable");
  return replacementIdentity;
}

/**
 * Another writer created the visible name while the verified original was set
 * aside, so neither copy could go back: the newer write holds the name. Both
 * copies stay under their temporary names (`quarantineName` holds exactly the
 * expected bytes, unwritten when checked; `replacementName`, when not null,
 * the replacement), and the caller decides whether anyone still needs them.
 */
export class DirectoryBoundFileSupersededError extends Error {
  override name = "DirectoryBoundFileSupersededError";
  constructor(
    readonly quarantineName: string,
    readonly replacementName: string | null,
  ) {
    super("directory-bound file was superseded while set aside");
  }
}

interface ReplaceIfBoundOptions {
  /**
   * Asked once the original is quarantined, before its bytes are verified:
   * true keeps it (restored, and the replace throws). A writer that opened the
   * file before the quarantine still writes it through its descriptor; no new
   * one can reach it by its name after.
   */
  stillWritten?: (file: DirectoryIdentity) => boolean;
}

function replaceFileInDirectoryIfBoundInternal(
  parentFd: number,
  fileName: string,
  expected: DirectoryIdentity,
  expectedBytes: Uint8Array,
  replacement: string | Uint8Array | null,
  options: ReplaceIfBoundOptions = {},
): DirectoryBoundRegularFileStat | null {
  const api = loadNativeDirectoryApi();
  const file = nativeString(fileName);
  const replacementName = replacement === null ? null : directoryFdTemporaryName("restore");
  let replacementIdentity: DirectoryBoundRegularFileStat | null = null;
  let replacementExists = false;
  if (replacementName && replacement !== null) {
    replacementIdentity = writeFileExclusiveInParent(parentFd, replacementName, replacement);
    replacementExists = true;
  }
  try {
    const observedFd = api.openat(
      parentFd,
      ptr(file),
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
      0,
    );
    if (observedFd < 0) {
      const errno = currentErrno(api);
      if (errno === ENOENT) {
        if (replacementName) {
          throw new Error("directory-bound file disappeared before replacement");
        }
        return null;
      }
      throw nativeDirectoryError("open bound file for removal", errno);
    }
    try {
      const observed = fstatSync(observedFd);
      if (observed.dev !== expected.dev || observed.ino !== expected.ino) {
        throw new Error("directory-bound file changed before removal");
      }
    } finally {
      closeSync(observedFd);
    }

    const quarantineName = directoryFdTemporaryName("remove");
    const quarantine = nativeString(quarantineName);
    if (api.renameat(parentFd, ptr(file), parentFd, ptr(quarantine)) !== 0) {
      throw nativeDirectoryError("quarantine directory-bound file", currentErrno(api));
    }

    let quarantineMatches = false;
    try {
      const written = options.stillWritten?.(expected) ?? false;
      const quarantineFd = api.openat(
        parentFd,
        ptr(quarantine),
        constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
        0,
      );
      if (quarantineFd < 0) throw nativeDirectoryError("open quarantined file", currentErrno(api));
      try {
        const quarantined = fstatSync(quarantineFd);
        quarantineMatches =
          !written &&
          quarantined.dev === expected.dev &&
          quarantined.ino === expected.ino &&
          hashFileDescriptor(quarantineFd) === createHash("sha256").update(expectedBytes).digest("hex");
      } finally {
        closeSync(quarantineFd);
      }
      if (!quarantineMatches) {
        const restoreResult = api.renameExclusive(
          parentFd,
          ptr(quarantine),
          parentFd,
          ptr(file),
          exclusiveRenameFlag(),
        );
        if (restoreResult !== 0) {
          throw nativeDirectoryError("restore replaced directory-bound file", currentErrno(api));
        }
        throw new Error("directory-bound file changed during removal");
      }
      if (replacementName) {
        const restore = nativeString(replacementName);
        const restoreResult = api.renameExclusive(parentFd, ptr(restore), parentFd, ptr(file), exclusiveRenameFlag());
        if (restoreResult !== 0) {
          const restoreError = nativeDirectoryError("restore directory-bound file", currentErrno(api));
          // Keep the verified candidate quarantined until the catch path can
          // restore it. The failure may be ENOENT/EIO rather than a confirmed
          // target collision, so deleting it here could remove the last
          // recoverable copy while leaving the shared path absent.
          throw restoreError;
        }
        replacementExists = false;
        quarantineMatches = false;
      }
      if (api.unlinkat(parentFd, ptr(quarantine), 0) !== 0) {
        throw nativeDirectoryError("remove quarantined directory-bound file", currentErrno(api));
      }
      return replacementIdentity;
    } catch (error) {
      if (quarantineMatches) {
        const restoreResult = api.renameExclusive(
          parentFd,
          ptr(quarantine),
          parentFd,
          ptr(file),
          exclusiveRenameFlag(),
        );
        if (restoreResult !== 0) {
          const restoreErrno = currentErrno(api);
          // Neither copy could be restored to the visible name. Preserve both
          // randomized entries for recovery instead of deleting the original
          // replacement in finally and losing one side of the failed save.
          if (replacementName && replacementExists) replacementExists = false;
          if (restoreErrno === EEXIST) throw new DirectoryBoundFileSupersededError(quarantineName, replacementName);
          throw new AggregateError(
            [error, nativeDirectoryError("restore quarantined directory-bound file", restoreErrno)],
            "directory-bound file removal and restore failed",
          );
        }
      }
      throw error;
    }
  } finally {
    if (replacementExists && replacementName) {
      const restore = nativeString(replacementName);
      api.unlinkat(parentFd, ptr(restore), 0);
    }
  }
}

function hashFileDescriptor(fileFd: number): string {
  const hash = createHash("sha256");
  let offset = 0;
  while (true) {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    const bytesRead = readSync(fileFd, chunk, 0, chunk.byteLength, offset);
    if (bytesRead === 0) return hash.digest("hex");
    hash.update(chunk.subarray(0, bytesRead));
    offset += bytesRead;
  }
}

function writeFileExclusiveInParent(
  parentFd: number,
  fileName: string,
  data: string | Uint8Array,
): DirectoryBoundRegularFileStat {
  const fileFd = openFileForExclusiveWriteInParent(parentFd, fileName);
  try {
    fchmodSync(fileFd, 0o600);
    const bytes = Buffer.from(data);
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(fileFd, bytes, offset, bytes.length - offset);
      if (written === 0) throw new Error("directory-bound file write made no progress");
      offset += written;
    }
    const metadata = fstatSync(fileFd);
    return {
      size: metadata.size,
      mtimeMs: metadata.mtimeMs,
      mode: metadata.mode & 0o777,
      dev: metadata.dev,
      ino: metadata.ino,
    };
  } finally {
    closeSync(fileFd);
  }
}

function openFileForExclusiveWriteInParent(parentFd: number, fileName: string): number {
  const api = loadNativeDirectoryApi();
  const file = nativeString(fileName);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const fileFd = api.openat(parentFd, ptr(file), flags, 0o600);
  if (fileFd < 0) throw nativeDirectoryError("create directory-bound file", currentErrno(api));
  try {
    fchmodSync(fileFd, 0o600);
    return fileFd;
  } catch (error) {
    closeSync(fileFd);
    throw error;
  }
}

/**
 * Recursively erases directory contents through a retained descriptor. This
 * remains bound to the opened inode even when its pathname is renamed.
 */
export function clearDirectoryContents(directoryFd: number): void {
  const api = loadNativeDirectoryApi();
  for (let pass = 0; pass < MAX_DIRECTORY_CLEAR_PASSES; pass++) {
    if (clearDirectoryContentsPass(api, directoryFd) === 0) return;
  }
  throw new Error("retained chat context directory cleanup did not converge");
}

function clearDirectoryContentsPass(api: NativeDirectoryApi, directoryFd: number): number {
  const dot = nativeString(".");
  const scanFd = api.openat(directoryFd, ptr(dot), DIRECTORY_OPEN_FLAGS, 0);
  if (scanFd < 0) throw nativeDirectoryError("open retained directory for cleanup", currentErrno(api));
  const directory = api.fdopendir(scanFd);
  if (!directory) {
    const errno = currentErrno(api);
    closeSync(scanFd);
    throw nativeDirectoryError("open directory stream", errno);
  }

  let entriesSeen = 0;
  let operationError: unknown;
  try {
    const readEntry = directoryEntryReader(api, directory);
    while (true) {
      const entry = readEntry("read directory stream");
      if (!entry) break;
      const name = readDirectoryEntryName(entry);
      if (isDotDirectoryEntry(name)) continue;
      entriesSeen++;
      clearDirectoryChild(api, directoryFd, name);
    }
  } catch (error) {
    operationError = error;
  }
  const closeResult = api.closedir(directory);
  const closeErrno = closeResult < 0 ? currentErrno(api) : 0;
  if (operationError) throw operationError;
  if (closeResult < 0) throw nativeDirectoryError("close directory stream", closeErrno);
  return entriesSeen;
}

/**
 * Removes one empty directory entry relative to its retained parent. Missing
 * entries are benign because a failed initialization may already have moved it.
 */
export function removeEmptyDirectoryEntryIfPresent(parentFd: number, childName: string): boolean {
  const api = loadNativeDirectoryApi();
  const child = nativeString(childName);
  const result = api.unlinkat(parentFd, ptr(child), removedirFlag());
  if (result === 0) return true;
  const errno = currentErrno(api);
  if (errno === ENOENT) return false;
  throw nativeDirectoryError("remove empty directory entry", errno);
}

/**
 * Moves one directory entry without following it. The destination name must
 * not exist, which makes publication one atomic no-replace operation.
 */
export function renameDirectoryEntryExclusive(
  sourceParentFd: number,
  sourceName: string,
  targetParentFd: number,
  targetName: string,
): void {
  const api = loadNativeDirectoryApi();
  const source = nativeString(sourceName);
  const target = nativeString(targetName);
  const flags = process.platform === "darwin" ? RENAME_EXCL : RENAME_NOREPLACE;
  const result = api.renameExclusive(sourceParentFd, ptr(source), targetParentFd, ptr(target), flags);
  if (result < 0) throw nativeDirectoryError("exclusive directory rename", currentErrno(api));
}

/**
 * Atomically moves an entry to a caller-owned quarantine. ENOENT is the only
 * benign outcome; symlinks and directories are moved as entries, not followed.
 */
export function quarantineDirectoryEntryIfPresent(
  sourceParentFd: number,
  sourceName: string,
  quarantineParentFd: number,
  quarantineName: string,
): boolean {
  const api = loadNativeDirectoryApi();
  const source = nativeString(sourceName);
  const target = nativeString(quarantineName);
  const result = api.renameat(sourceParentFd, ptr(source), quarantineParentFd, ptr(target));
  if (result === 0) return true;
  const errno = currentErrno(api);
  if (errno === ENOENT) return false;
  throw nativeDirectoryError("directory quarantine rename", errno);
}

/** Test seam: runs a synchronous `run` against the native calls `override` returns, then restores them. */
export function __test__withNativeDirectoryApi<T>(
  override: (api: NativeDirectoryApi) => Partial<NativeDirectoryApi>,
  run: () => T,
): T {
  const real = loadNativeDirectoryApi();
  nativeApi = { ...real, ...override(real) };
  try {
    return run();
  } finally {
    nativeApi = real;
  }
}

function loadNativeDirectoryApi(): NativeDirectoryApi {
  if (nativeApi) return nativeApi;
  if (process.platform !== "linux" && process.platform !== "darwin") {
    throw new Error(`chat context directory publication is unsupported on ${process.platform}`);
  }
  const libraryPath = process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
  const errnoSymbol = process.platform === "darwin" ? "__error" : "__errno_location";
  const exclusiveSymbol = process.platform === "darwin" ? "renameatx_np" : "syscall";
  const exclusiveArgs =
    process.platform === "darwin"
      ? [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32]
      : [FFIType.i64, FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32];
  const library = dlopen(libraryPath, {
    fdopendir: {
      args: [FFIType.i32],
      returns: FFIType.ptr,
    },
    readdir_r: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    closedir: {
      args: [FFIType.ptr],
      returns: FFIType.i32,
    },
    openat: {
      args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.u32],
      returns: FFIType.i32,
    },
    mkdirat: {
      args: [FFIType.i32, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
    unlinkat: {
      args: [FFIType.i32, FFIType.ptr, FFIType.i32],
      returns: FFIType.i32,
    },
    renameat: {
      args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr],
      returns: FFIType.i32,
    },
    [exclusiveSymbol]: {
      args: exclusiveArgs,
      returns: process.platform === "darwin" ? FFIType.i32 : FFIType.i64,
    },
    [errnoSymbol]: {
      args: [],
      returns: FFIType.ptr,
    },
  });
  const nativeExclusive = library.symbols[exclusiveSymbol] as (...args: unknown[]) => number | bigint;
  const renameExclusive =
    process.platform === "darwin"
      ? (sourceParentFd: number, source: Pointer, targetParentFd: number, target: Pointer, flags: number): number =>
          Number(nativeExclusive(sourceParentFd, source, targetParentFd, target, flags))
      : (sourceParentFd: number, source: Pointer, targetParentFd: number, target: Pointer, flags: number): number => {
          const syscallNumber = LINUX_RENAMEAT2_SYSCALL[process.arch];
          if (syscallNumber === undefined) {
            throw new Error(`renameat2 syscall is unsupported on Linux ${process.arch}`);
          }
          return Number(nativeExclusive(syscallNumber, sourceParentFd, source, targetParentFd, target, flags));
        };
  nativeApi = {
    fdopendir: library.symbols.fdopendir,
    readdirR: library.symbols.readdir_r,
    closedir: library.symbols.closedir,
    openat: library.symbols.openat,
    mkdirat: library.symbols.mkdirat,
    unlinkat: library.symbols.unlinkat,
    renameat: library.symbols.renameat,
    renameExclusive,
    errno: library.symbols[errnoSymbol],
  } as NativeDirectoryApi;
  return nativeApi;
}

function openDirectoryPathFd(rootFd: number, segments: readonly string[]): number {
  const api = loadNativeDirectoryApi();
  const dot = nativeString(".");
  let currentFd = api.openat(rootFd, ptr(dot), DIRECTORY_OPEN_FLAGS, 0);
  if (currentFd < 0) throw nativeDirectoryError("retain directory root", currentErrno(api));
  try {
    for (const segment of segments) {
      const child = nativeString(segment);
      const created = api.mkdirat(currentFd, ptr(child), 0o700);
      const mkdirErrno = created < 0 ? currentErrno(api) : 0;
      // The open decides whether the folder is usable: mkdir's errno is read in a second FFI call and can
      // come back clobbered (11 on the Linux runner). O_DIRECTORY|O_NOFOLLOW still refuses a file or symlink.
      const childFd = api.openat(currentFd, ptr(child), DIRECTORY_OPEN_FLAGS, 0);
      if (childFd < 0) {
        if (created < 0 && mkdirErrno !== EEXIST) throw nativeDirectoryError("create directory child", mkdirErrno);
        throw nativeDirectoryError("open directory path child", currentErrno(api));
      }
      closeSync(currentFd);
      currentFd = childFd;
    }
    return currentFd;
  } catch (error) {
    closeSync(currentFd);
    throw error;
  }
}

function openExistingDirectoryPathFd(rootFd: number, segments: readonly string[]): number | null {
  const api = loadNativeDirectoryApi();
  const dot = nativeString(".");
  let currentFd = api.openat(rootFd, ptr(dot), DIRECTORY_OPEN_FLAGS, 0);
  if (currentFd < 0) throw nativeDirectoryError("retain directory root", currentErrno(api));
  try {
    for (const segment of segments) {
      const child = nativeString(segment);
      const childFd = api.openat(currentFd, ptr(child), DIRECTORY_OPEN_FLAGS, 0);
      if (childFd < 0) {
        const errno = currentErrno(api);
        if (errno === ENOENT) {
          closeSync(currentFd);
          return null;
        }
        throw nativeDirectoryError("open existing directory path child", errno);
      }
      closeSync(currentFd);
      currentFd = childFd;
    }
    return currentFd;
  } catch (error) {
    closeSync(currentFd);
    throw error;
  }
}

function clearDirectoryChild(api: NativeDirectoryApi, parentFd: number, child: Buffer): void {
  const childFd = api.openat(parentFd, ptr(child), DIRECTORY_OPEN_FLAGS, 0);
  if (childFd >= 0) {
    try {
      clearDirectoryContents(childFd);
    } finally {
      closeSync(childFd);
    }
    const result = api.unlinkat(parentFd, ptr(child), removedirFlag());
    if (result < 0 && currentErrno(api) !== ENOENT) {
      throw nativeDirectoryError("remove directory child", currentErrno(api));
    }
    return;
  }

  const openErrno = currentErrno(api);
  if (openErrno === ENOENT) return;
  if (!isNonDirectoryOpenError(openErrno) && !nonDirectoryChildAt(api, parentFd, child)) {
    throw nativeDirectoryError("open directory child for cleanup", openErrno);
  }
  const result = api.unlinkat(parentFd, ptr(child), 0);
  if (result < 0 && currentErrno(api) !== ENOENT) {
    throw nativeDirectoryError("remove file child", currentErrno(api));
  }
}

/**
 * Reads one entry at a time from `directory`, null at its end. readdir_r hands back its error number
 * as the result, set inside the same libc call. Plain readdir only signals an error through errno,
 * which this module can read only with a second FFI call, and on the Linux runner that second read
 * turned a normal end of directory into "errno 11" (#4607).
 *
 * libc writes each entry into `entry`, so the closure keeps the array itself, never only its address:
 * an array reached through nothing but a `ptr()` number can be collected mid-scan, and libc then
 * writes into memory another object owns.
 */
function directoryEntryReader(api: NativeDirectoryApi, directory: Pointer): (operation: string) => Buffer | null {
  const entry = new BigUint64Array(DIRECTORY_ENTRY_BUFFER_BYTES / 8);
  const entryBytes = Buffer.from(entry.buffer);
  const result = new BigUint64Array(1);
  return (operation) => {
    const status = api.readdirR(directory, ptr(entry), ptr(result));
    if (status !== 0) throw nativeDirectoryError(operation, status);
    return result[0] === 0n ? null : entryBytes;
  };
}

/** A copy of the entry's NUL-terminated name: the entry buffer is overwritten by the next read. */
function readDirectoryEntryName(entry: Buffer): Buffer {
  const nameOffset = process.platform === "darwin" ? DARWIN_DIRENT_NAME_OFFSET : LINUX_DIRENT_NAME_OFFSET;
  const maxNameBytes = process.platform === "darwin" ? DARWIN_DIRENT_NAME_MAX_BYTES : LINUX_DIRENT_NAME_MAX_BYTES;
  const field = entry.subarray(nameOffset, nameOffset + maxNameBytes);
  const terminator = field.indexOf(0);
  return Buffer.concat([field.subarray(0, terminator === -1 ? field.length : terminator), Buffer.from([0])]);
}

function isDotDirectoryEntry(name: Buffer): boolean {
  return (
    (name.length === 2 && name[0] === 0x2e && name[1] === 0) ||
    (name.length === 3 && name[0] === 0x2e && name[1] === 0x2e && name[2] === 0)
  );
}

function removedirFlag(): number {
  return process.platform === "darwin" ? DARWIN_AT_REMOVEDIR : LINUX_AT_REMOVEDIR;
}

function exclusiveRenameFlag(): number {
  return process.platform === "darwin" ? RENAME_EXCL : RENAME_NOREPLACE;
}

function isNonDirectoryOpenError(errno: number): boolean {
  return errno === ENOTDIR || errno === LINUX_ELOOP || errno === DARWIN_ELOOP;
}

/**
 * The inode, not errno, decides when a directory open failed with an unexpected errno. currentErrno reads
 * errno in a second FFI call, and on the Linux CI runner a regular file's O_DIRECTORY open read back 11
 * there while an immediate second open read ENOTDIR.
 */
export function isNonDirectoryChildAt(parentFd: number, childName: string): boolean {
  return nonDirectoryChildAt(loadNativeDirectoryApi(), parentFd, nativeString(childName));
}

function nonDirectoryChildAt(api: NativeDirectoryApi, parentFd: number, child: Buffer): boolean {
  const fd = api.openat(parentFd, ptr(child), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW, 0);
  if (fd < 0) return isNonDirectoryOpenError(currentErrno(api));
  try {
    return !fstatSync(fd).isDirectory();
  } finally {
    closeSync(fd);
  }
}

function nativeString(value: string): Buffer {
  if (!value || value.includes("/") || value.includes("\0")) {
    throw new Error("directory-fd operations require one safe path segment");
  }
  return Buffer.from(`${value}\0`);
}

function safeRelativePathSegments(relativePath: string): string[] {
  if (!relativePath || relativePath.startsWith("/") || relativePath.includes("\0")) {
    throw new Error("directory-fd operations require a safe relative path");
  }
  const segments = relativePath.split(/[\\/]/);
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("directory-fd operations require safe relative path segments");
  }
  return segments;
}

function currentErrno(api: NativeDirectoryApi): number {
  return read.i32(api.errno(), 0);
}

function nativeDirectoryError(operation: string, errno: number): NodeJS.ErrnoException {
  const error = new Error(`${operation} failed with errno ${errno}`) as NodeJS.ErrnoException;
  error.errno = errno;
  error.code =
    errno === EACCES ? "EACCES" : errno === EEXIST ? "EEXIST" : errno === ENOENT ? "ENOENT" : `ERRNO_${errno}`;
  return error;
}
