/**
 * Whether a process still holds a file open for writing. A save that replaces
 * a file by renaming a new one over it leaves such a writer writing into the
 * replaced copy through its descriptor, where the write is lost; a conditional
 * save asks this first and refuses instead. The in-VM Drive replace asks the
 * kernel instead, through a read lease a root probe takes
 * (`PROJECT_DRIVE_WRITER_PROBE_SCRIPT`), since each chat there is its own uid.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import type { DirectoryIdentity } from "@/agent/directory-fd.ts";

/** `open(2)` access-mode bits of the `flags:` line in `/proc/<pid>/fdinfo/<fd>` (octal). */
const O_ACCMODE = 0o3;
const O_RDONLY = 0;

/**
 * True when any process this worker can inspect holds the file open for
 * writing: a descriptor not opened read-only, or a shared writable mapping.
 * Processes of other users are unreadable and skipped: in the worker
 * container every process, the host-tree agents it starts included, runs as
 * the image's one `worker` user. A descriptor whose access mode cannot be read
 * counts as writing, and so does a `/proc` that cannot be listed: the caller
 * then restores the page instead of deleting it. The worker runs on Linux; a
 * host without `/proc` (a macOS test run) has no descriptors to list, so the
 * answer there is false. A process in another PID namespace (the local
 * stack's Cursor sidecar shares the artifacts volume) is not visible here.
 */
export function fileOpenForWriting(file: DirectoryIdentity): boolean {
  if (!existsSync("/proc")) return false;
  let pids: string[];
  try {
    pids = readdirSync("/proc");
  } catch {
    return true;
  }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue;
    const base = `/proc/${pid}`;
    let fds: string[];
    try {
      fds = readdirSync(`${base}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      let target: DirectoryIdentity;
      try {
        target = statSync(`${base}/fd/${fd}`, { bigint: true });
      } catch {
        continue;
      }
      if (!sameFile(target, file)) continue;
      const flags = descriptorFlags(`${base}/fdinfo/${fd}`);
      if (flags === null || (flags & O_ACCMODE) !== O_RDONLY) return true;
    }
    if (sharedWritableMapping(`${base}/maps`, file)) return true;
  }
  return false;
}

/**
 * Whether two identities name one file, compared as doubles: the identity a
 * caller holds comes from a plain `fstat`, whose numbers are doubles, so an
 * exact bigint of an inode past 2^53 would never equal it. Two inodes that
 * round alike only make the save refuse, never land.
 */
function sameFile(a: DirectoryIdentity, b: DirectoryIdentity): boolean {
  return Number(a.dev) === Number(b.dev) && Number(a.ino) === Number(b.ino);
}

function descriptorFlags(fdinfo: string): number | null {
  try {
    const line = readFileSync(fdinfo, "utf8")
      .split("\n")
      .find((entry) => entry.startsWith("flags:"));
    const flags = line ? Number.parseInt(line.slice("flags:".length).trim(), 8) : Number.NaN;
    return Number.isNaN(flags) ? null : flags;
  } catch {
    return null;
  }
}

function sharedWritableMapping(maps: string, file: DirectoryIdentity): boolean {
  let text: string;
  try {
    text = readFileSync(maps, "utf8");
  } catch {
    return false;
  }
  return text.split("\n").some((line) => mapsLineWritesFile(line, file));
}

/** A `/proc/<pid>/maps` line (`start-end perms offset major:minor inode path`) of a shared writable mapping of `file`. */
function mapsLineWritesFile(line: string, file: DirectoryIdentity): boolean {
  const [, perms, , device, inode] = line.split(/\s+/);
  if (!perms?.includes("w") || !perms.includes("s") || !inode || !/^\d+$/.test(inode)) return false;
  const parts = (device ?? "").split(":");
  if (parts.length !== 2 || !parts.every((part) => /^[0-9a-f]+$/i.test(part))) return false;
  const [major, minor] = parts.map((part) => BigInt(`0x${part}`)) as [bigint, bigint];
  return sameFile({ dev: makeDevice(major, minor), ino: BigInt(inode) }, file);
}

export const __test__mapsLineWritesFile = mapsLineWritesFile;

// Linux's dev_t encoding (glibc `gnu_dev_makedev`), the inverse of the `major:minor` maps prints.
function makeDevice(major: bigint, minor: bigint): bigint {
  return ((major & 0xfffff000n) << 32n) | ((major & 0xfffn) << 8n) | ((minor & 0xffffff00n) << 12n) | (minor & 0xffn);
}
