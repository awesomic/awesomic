import { closeSync, createReadStream, fstatSync, read } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { CHAT_CONTEXT_CLEANUP_MAX_DEPTH } from "@/agent/chat-context-cleanup.ts";
import {
  DIRECTORY_OPEN_FLAGS,
  type DirectoryNameStream,
  openDirectoryNameStreamAt,
  openEnumeratedDirectoryChildFd,
  openEnumeratedFileForReadAt,
  openFileForReadAt,
} from "@/agent/directory-fd.ts";
import type { ByteRange } from "@/api/lib/http-range.ts";
import { WorkspaceTreeTooDeepError } from "@/shared/errors.ts";
import { nodeReadableToWeb } from "@/shared/node-readable-to-web.ts";

export type OpenFileBelowRoot = (rootFd: number, path: string) => number | null | Promise<number | null>;

export interface OpenedRegularFile {
  /** Owned by the caller: stream it with `streamOpenedFile` or close it. */
  fd: number;
  size: number;
  /** More than one means another name shares these bytes; `realpath` cannot see it. */
  nlink: number;
}

/**
 * Opens the regular file at `relativePath` below `rootPath` along descriptors
 * that never follow a link (`openFileForReadAt` by default), so the bytes a
 * caller serves are the very file it validated, not whatever a name points at
 * by the time the read starts. Null when no regular file is there (missing, a
 * link anywhere on the path, a folder, a FIFO). A root that cannot be opened
 * throws, ENOENT included.
 */
export async function openRegularFileBelow(
  rootPath: string,
  relativePath: string,
  openAt: OpenFileBelowRoot = openFileForReadAt,
): Promise<OpenedRegularFile | null> {
  const root = await open(rootPath, DIRECTORY_OPEN_FLAGS);
  let fd: number | null = null;
  try {
    fd = await openAt(root.fd, relativePath);
    if (fd === null) return null;
    const file = fstatSync(fd);
    if (!file.isFile()) {
      closeSync(fd);
      return null;
    }
    return { fd, size: file.size, nlink: file.nlink };
  } catch (error) {
    if (fd !== null) closeSync(fd);
    throw error;
  } finally {
    await root.close();
  }
}

/** Streams an opened descriptor (closing it when done), optionally one inclusive byte range of it. */
export function streamOpenedFile(fd: number, range?: ByteRange): ReadableStream {
  const stream = createReadStream("", {
    fd,
    autoClose: true,
    ...(range ? { start: range.start, end: range.end } : {}),
  });
  return nodeReadableToWeb(stream) as unknown as ReadableStream;
}

/** Reads at most `maxBytes` (the size the caller checked on this descriptor) from its start, without closing it. */
export async function readOpenedFile(fd: number, maxBytes: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(maxBytes);
  let offset = 0;
  while (offset < maxBytes) {
    const count = await readAt(fd, buffer, offset, maxBytes - offset, offset);
    if (count === 0) break;
    offset += count;
  }
  return buffer.subarray(0, offset);
}

/**
 * Copies an opened descriptor's bytes, from its start, into `destination` a chunk
 * at a time, without closing either. A write may take only part of a chunk; the
 * rest is written before the next read, and a write that takes nothing fails the
 * copy rather than dropping bytes.
 */
export async function copyOpenedFile(fd: number, destination: Pick<FileHandle, "write">): Promise<void> {
  const chunk = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  for (let position = 0; ; ) {
    const count = await readAt(fd, chunk, 0, chunk.length, position);
    if (count === 0) return;
    for (let written = 0; written < count; ) {
      const { bytesWritten } = await destination.write(chunk, written, count - written);
      if (!(bytesWritten > 0)) throw new Error(`copy made no progress: a write took none of ${count - written} bytes`);
      written += bytesWritten;
    }
    position += count;
  }
}

/** The copy's read buffer, not a limit: any file size copies. */
const COPY_CHUNK_BYTES = 1024 * 1024;

function readAt(fd: number, buffer: Buffer, offset: number, length: number, position: number): Promise<number> {
  return new Promise((resolve, reject) => {
    read(fd, buffer, offset, length, position, (error, count) => (error ? reject(error) : resolve(count)));
  });
}

/** A directory the walk is about to enter. */
export interface DescriptorTreeDirectory {
  kind: "directory";
  /** Relative to the walked directory, `/`-separated. */
  path: string;
  mode: number;
}

/**
 * A regular file with exactly one link, opened without following a link. The
 * descriptor is open only for the visit; the walk closes it afterwards.
 */
export interface DescriptorTreeFile {
  kind: "file";
  /** Relative to the walked directory, `/`-separated. */
  path: string;
  fd: number;
  size: number;
  mode: number;
  modifiedAt: Date;
}

export interface DescriptorTreeWalk {
  /**
   * Called for every name a listing yields, before `admit` and whatever it turns
   * out to be (a folder, a file, a link, a socket, a hard-linked file); return
   * "stop" to end the walk, which is how a caller caps the entries it will walk.
   */
  enumerate?(path: string): "stop" | undefined;
  /**
   * Decides from the path alone whether an entry may be opened at all; false
   * leaves it out, a folder with everything below it. Asked with
   * `isDirectory: false` for every entry, then again with `true` once the entry
   * is known to be a real directory (folder-only ignore patterns need the kind).
   */
  admit(path: string, isDirectory: boolean): boolean;
  /** Return "stop" to end the walk early. A folder is visited before anything below it. */
  visit(entry: DescriptorTreeDirectory | DescriptorTreeFile): Promise<"stop" | undefined>;
  /**
   * How a file is opened by its one enumerated name through its parent's
   * descriptor; `openEnumeratedFileForReadAt` unless a test races it.
   */
  openFileAt?: OpenFileBelowRoot;
}

/**
 * Walks every real directory and single-link regular file below `directoryFd`
 * through descriptors that never follow a link: each entry is opened by its one
 * enumerated name through its parent's descriptor (never re-split, so `a\b` is
 * that entry), and a file's type and link count are read from the descriptor its
 * bytes will come from. So a name swapped for a link or for a hard link to
 * someone's provider state after the check cannot change what a visitor reads.
 * Links, devices, FIFOs, sockets, files with a second hard link (`realpath`
 * cannot see that other name) and entries that vanish mid-walk are left out.
 * `directoryFd` stays owned by the caller.
 *
 * The walk is depth-first and reads each listing a name at a time: a folder is
 * finished and closed before its next sibling is opened, so it holds one
 * descriptor per level of depth (plus the entry being visited), however wide
 * the tree is, and never a whole listing in memory. Depth is bounded the way
 * the chat-context cleanup walk bounds it (`CHAT_CONTEXT_CLEANUP_MAX_DEPTH`): an
 * admitted folder deeper than that throws `WorkspaceTreeTooDeepError` before its
 * listing is opened, so a deep chain is refused instead of running the process
 * out of descriptors.
 */
export async function walkSingleLinkTree(directoryFd: number, walk: DescriptorTreeWalk): Promise<void> {
  const openFileAt = walk.openFileAt ?? openEnumeratedFileForReadAt;
  const stack: Array<{ listing: DirectoryNameStream; path: string }> = [];
  let unwinding = true;
  try {
    stack.push({ listing: openDirectoryNameStreamAt(directoryFd), path: "" });
    for (let frame = stack.at(-1); frame; frame = stack.at(-1)) {
      const name = frame.listing.next();
      if (name === null) {
        stack.pop();
        frame.listing.close();
        continue;
      }
      const path = frame.path ? `${frame.path}/${name}` : name;
      if (walk.enumerate?.(path) === "stop") break;
      if (!walk.admit(path, false)) continue;
      const childFd = openEnumeratedChild(frame.listing.fd, name);
      if (childFd === "gone") continue;
      if (childFd !== null) {
        const child = await enterDirectory(childFd, path, walk);
        if (child === "stop") break;
        if (child) stack.push({ listing: child, path });
        continue;
      }
      const fd = await openFileAt(frame.listing.fd, name);
      if (fd === null) continue;
      try {
        const file = fstatSync(fd);
        if (!file.isFile() || file.nlink !== 1) continue;
        const entry: DescriptorTreeFile = {
          kind: "file",
          path,
          fd,
          size: file.size,
          mode: file.mode & 0o777,
          modifiedAt: file.mtime,
        };
        if ((await walk.visit(entry)) === "stop") break;
      } finally {
        closeSync(fd);
      }
    }
    unwinding = false;
  } finally {
    // Only an early stop or an error leaves listings open; an error is the one to report.
    for (const frame of stack.reverse()) {
      if (unwinding) frame.listing.abandon();
      else frame.listing.close();
    }
  }
}

/**
 * Visits an opened directory and opens its listing (closing `childFd` either
 * way); null when `admit` leaves it out.
 */
async function enterDirectory(
  childFd: number,
  path: string,
  walk: DescriptorTreeWalk,
): Promise<DirectoryNameStream | "stop" | null> {
  try {
    if (!walk.admit(path, true)) return null;
    if (path.split("/").length > CHAT_CONTEXT_CLEANUP_MAX_DEPTH) {
      throw new WorkspaceTreeTooDeepError(CHAT_CONTEXT_CLEANUP_MAX_DEPTH);
    }
    const mode = fstatSync(childFd).mode & 0o777;
    if ((await walk.visit({ kind: "directory", path, mode })) === "stop") return "stop";
    return openDirectoryNameStreamAt(childFd);
  } finally {
    closeSync(childFd);
  }
}
/** A directory descriptor, null for anything else, "gone" when the entry vanished mid-walk. */
function openEnumeratedChild(parentFd: number, name: string): number | null | "gone" {
  try {
    return openEnumeratedDirectoryChildFd(parentFd, name);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return "gone";
    throw error;
  }
}
