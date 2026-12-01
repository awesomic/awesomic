import { closeSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, type Stats } from "node:fs";
import { basename, join } from "node:path";
import {
  clearDirectoryContents,
  createDirectoryChildExclusiveFd,
  DIRECTORY_OPEN_FLAGS,
  type DirectoryIdentity,
  openDirectoryPathAt,
  removeEmptyDirectoryEntryIfPresent,
} from "@/agent/directory-fd.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("provider-auth-host-directory");
const OWNER_PRIVATE_DIRECTORY_MODE = 0o700;
const GROUP_AND_OTHER_BITS = 0o077;

/**
 * A host directory opened once and reached through its descriptor from then
 * on. `path` is what the provider CLI is told; `identity` is the inode the
 * worker checked, so a path that later names something else is caught.
 */
export interface PinnedHostDirectory {
  readonly path: string;
  readonly name: string;
  readonly fd: number;
  readonly identity: DirectoryIdentity;
}

function unsafeDirectory(path: string, reason: string, cause?: unknown): Error {
  log.warn("host provider credential directory refused", { path, reason });
  return new Error(`Provider auth directory ${path} ${reason}`, cause === undefined ? undefined : { cause });
}

function workerUid(path: string): number {
  const uid = process.getuid?.();
  // No uid means no ownership to compare: there is nothing to fall back to.
  if (uid === undefined) throw unsafeDirectory(path, "cannot be checked for ownership on this platform");
  return uid;
}

function pinned(path: string, name: string, fd: number, metadata: Stats): PinnedHostDirectory {
  return { path, name, fd, identity: { dev: metadata.dev, ino: metadata.ino } };
}

/**
 * Opens one of the fixed host roots in the shared system temp directory. The
 * name is fixed (the auth root's is a wire contract with the runner), so any
 * host user can create it first: the root must belong to this worker and admit
 * no group or other user, and is checked and repaired through one no-follow
 * descriptor so nothing can be swapped between the check and the repair. Only
 * an owner-only mode narrower than 0700 (a strict umask) is repaired; a mode
 * another user could already use is refused and left as found.
 */
export function openOwnedHostRoot(path: string): PinnedHostDirectory {
  try {
    mkdirSync(path, { recursive: true, mode: OWNER_PRIVATE_DIRECTORY_MODE });
  } catch (error) {
    // Whatever is already there, the no-follow open below decides.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  let fd: number;
  try {
    fd = openSync(path, DIRECTORY_OPEN_FLAGS);
  } catch (error) {
    throw unsafeDirectory(path, "is a link, not a directory, or not readable by its owner", error);
  }
  try {
    const metadata = fstatSync(fd);
    if (!metadata.isDirectory()) throw unsafeDirectory(path, "is not a directory");
    if (metadata.uid !== workerUid(path)) throw unsafeDirectory(path, "is owned by another user");
    if ((metadata.mode & GROUP_AND_OTHER_BITS) !== 0) throw unsafeDirectory(path, "is open to other users");
    // 0o7777, not 0o777: the repair also clears setuid, setgid and sticky bits.
    if ((metadata.mode & 0o7777) !== OWNER_PRIVATE_DIRECTORY_MODE) fchmodSync(fd, OWNER_PRIVATE_DIRECTORY_MODE);
    return pinned(path, basename(path), fd, metadata);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/**
 * Below a checked private root only this worker (or the superuser) can have
 * made an entry, so a child is made private through its own descriptor, the
 * way the remote Claude state script does, after its owner is checked.
 */
function ownedChild(parent: PinnedHostDirectory, name: string, fd: number): PinnedHostDirectory {
  const path = join(parent.path, name);
  try {
    const metadata = fstatSync(fd);
    if (metadata.uid !== workerUid(path)) throw unsafeDirectory(path, "is owned by another user");
    fchmodSync(fd, OWNER_PRIVATE_DIRECTORY_MODE);
    return pinned(path, name, fd, metadata);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Creates this turn's own directory through the checked parent; an existing name is refused. */
export function createOwnedHostChild(parent: PinnedHostDirectory, name: string): PinnedHostDirectory {
  const fd = createDirectoryChildExclusiveFd(parent.fd, name);
  try {
    return ownedChild(parent, name, fd);
  } catch (error) {
    // This call made the (still empty) directory, so it takes it back.
    try {
      removeEmptyDirectoryEntryIfPresent(parent.fd, name);
    } catch {
      // The refusal above is the error that matters; an empty private directory stays.
    }
    throw error;
  }
}

/** Opens, creating when missing, a directory that outlives the turn (a chat's Claude state). */
export function openOwnedHostChild(parent: PinnedHostDirectory, name: string): PinnedHostDirectory {
  return ownedChild(parent, name, openDirectoryPathAt(parent.fd, name));
}

/**
 * The provider CLI is handed paths, not descriptors. This proves each path
 * still names the directory checked here, so a root renamed away and replaced
 * by a link after its check fails the turn instead of steering the CLI.
 */
export function assertHostDirectoryPathsPinned(directories: readonly PinnedHostDirectory[]): void {
  for (const directory of directories) {
    let metadata: Stats;
    try {
      metadata = lstatSync(directory.path);
    } catch (error) {
      throw unsafeDirectory(directory.path, "was moved after its check", error);
    }
    if (
      metadata.isSymbolicLink() ||
      metadata.dev !== directory.identity.dev ||
      metadata.ino !== directory.identity.ino
    ) {
      throw unsafeDirectory(directory.path, "was replaced after its check");
    }
  }
}

/** Removes a directory this turn created, through its descriptors, wherever its path now points. */
export function removeOwnedHostChild(parent: PinnedHostDirectory, child: PinnedHostDirectory): void {
  clearDirectoryContents(child.fd);
  removeEmptyDirectoryEntryIfPresent(parent.fd, child.name);
}

export function closeHostDirectories(directories: readonly PinnedHostDirectory[]): void {
  for (const directory of directories) closeSync(directory.fd);
}
