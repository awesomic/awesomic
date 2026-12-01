import { closeSync, fstatSync, openSync } from "node:fs";
import JSZip from "jszip";
import {
  DIRECTORY_OPEN_FLAGS,
  isNonDirectoryChildAt,
  openExistingDirectoryPathAt,
  openFileForReadAt,
} from "@/agent/directory-fd.ts";
import { type DescriptorTreeFile, readOpenedFile, walkSingleLinkTree } from "@/api/lib/descriptor-bound-file.ts";
import { WorkspaceTreeTooDeepError } from "@/shared/errors.ts";
import { ARTIFACT_PATHS } from "@/shared/index.ts";
import { mimeTypeForPath } from "@/shared/media-kind.ts";
import { isAgentCwdPlatformPath } from "./agent-cwd-platform-path-policy.ts";
import {
  ARCHIVE_MAX_FILES,
  ARCHIVE_MAX_TOTAL_BYTES,
  archiveEntryCompression,
  archiveFileCountLimitMessage,
  archiveSizeLimitMessage,
} from "./files-archive.ts";

export interface ArtifactFolderTooLarge {
  kind: "too_large";
  /** The project Files archive route's own 413 copy for the cap that was crossed, or the walk's depth refusal. */
  message: string;
}

export type ArtifactFolderArchive =
  | { kind: "forbidden" }
  | { kind: "not_found" }
  | ArtifactFolderTooLarge
  | { kind: "archive"; stream: ReadableStream<Uint8Array> };

/**
 * `GET /artifacts/<root>/<folder>/archive.zip`. A run or task root can be a
 * legacy task-mode chat's own working tree, with its provider state (logins
 * included) beside the folder, so nothing here follows a name: the folder is a
 * real directory directly below the root (a link under its name, such as
 * `all -> .`, is refused rather than archiving the root), and its files come
 * from `walkSingleLinkTree`, which leaves out links and hard-linked files and
 * reads each member's bytes from the descriptor it checked. A member whose path
 * from the root is platform state under the session Files route's policy
 * (`isAgentCwdPlatformPath`) is left out at any depth.
 *
 * The archive is built in the singleton worker, so it keeps the project Files
 * archive's caps (`ARCHIVE_MAX_FILES`, `ARCHIVE_MAX_TOTAL_BYTES`) and its
 * per-member compression: a first pass counts the entries and the members'
 * sizes from their descriptors without reading a byte, and a folder over either
 * cap is refused before anything is read. The file cap counts every entry the
 * walk meets, folders and left-out links, sockets and platform state included,
 * so a tree of empty folders cannot walk past it either. The second pass reads
 * the members asynchronously and still stops at the caps if the folder grew in
 * between; the zip itself is streamed to the response, never held whole.
 *
 * A name with a backslash is left out of the zip: an entry name separates folders
 * with `/` only, and extractors that read `\` as a separator would unpack
 * `..\..\x` outside the folder they were given.
 */
export async function buildArtifactFolderArchive(rootPath: string, folder: string): Promise<ArtifactFolderArchive> {
  if (!folder || folder === "." || folder === ".." || /[/\\\0]/.test(folder) || isAgentCwdPlatformPath(folder)) {
    return { kind: "forbidden" };
  }
  let rootFd: number;
  try {
    rootFd = openSync(rootPath, DIRECTORY_OPEN_FLAGS);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { kind: "not_found" };
    throw error;
  }
  try {
    let folderFd: number | null;
    try {
      folderFd = openExistingDirectoryPathAt(rootFd, folder);
    } catch (error) {
      if (isNonDirectoryChildAt(rootFd, folder)) return { kind: "forbidden" };
      throw error;
    }
    if (folderFd === null) return { kind: "not_found" };
    try {
      if (!hasRegularFile(folderFd, ARTIFACT_PATHS.INDEX_HTML)) return { kind: "not_found" };
      const measured = await walkArchiveMembers(folderFd, folder);
      if (measured) return measured;
      const zip = new JSZip();
      const grown = await walkArchiveMembers(folderFd, folder, async (member) => {
        zip.file(member.path, await readOpenedFile(member.fd, member.size), {
          binary: true,
          // A ZIP (DOS) timestamp cannot hold anything before 1980.
          date: member.modifiedAt.getUTCFullYear() >= 1980 ? member.modifiedAt : undefined,
          compression: archiveEntryCompression(mimeTypeForPath(member.path)),
          compressionOptions: { level: 1 },
        });
      });
      if (grown) return grown;
      return { kind: "archive", stream: streamZip(zip) };
    } finally {
      closeSync(folderFd);
    }
  } finally {
    closeSync(rootFd);
  }
}

/**
 * One pass over the folder's archivable members; null when it stays within the
 * caps. Without `read` it only measures, so a byte total it reports is the
 * folder's whole size; with `read` it stops before reading a member that would
 * cross a cap.
 */
async function walkArchiveMembers(
  folderFd: number,
  folder: string,
  read?: (member: DescriptorTreeFile) => Promise<void>,
): Promise<ArtifactFolderTooLarge | null> {
  // ARCHIVE_MAX_FILES caps entries here, not only members: see buildArtifactFolderArchive.
  let entries = 0;
  let bytes = 0;
  try {
    await walkSingleLinkTree(folderFd, {
      enumerate: () => {
        entries += 1;
        return entries > ARCHIVE_MAX_FILES ? "stop" : undefined;
      },
      admit: (path) => !path.includes("\\") && !isAgentCwdPlatformPath(`${folder}/${path}`),
      visit: async (entry) => {
        if (entry.kind !== "file") return;
        bytes += entry.size;
        if (!read) return;
        if (bytes > ARCHIVE_MAX_TOTAL_BYTES) return "stop";
        await read(entry);
      },
    });
  } catch (error) {
    if (error instanceof WorkspaceTreeTooDeepError) return { kind: "too_large", message: error.message };
    throw error;
  }
  if (entries > ARCHIVE_MAX_FILES) {
    return { kind: "too_large", message: archiveFileCountLimitMessage(ARCHIVE_MAX_FILES) };
  }
  if (bytes > ARCHIVE_MAX_TOTAL_BYTES) {
    return { kind: "too_large", message: archiveSizeLimitMessage(bytes, ARCHIVE_MAX_TOTAL_BYTES) };
  }
  return null;
}

/**
 * The zip, generated a chunk at a time as the response is read. JSZip's own Node
 * stream is a `readable-stream` v2 object that Bun's web adapters cannot iterate,
 * so its internal stream helper is bridged here: paused whenever the response
 * has a full queue, resumed on the next pull, and stopped when the download is
 * cancelled.
 */
function streamZip(zip: JSZip): ReadableStream<Uint8Array> {
  const helper = zip.generateInternalStream({ type: "uint8array", streamFiles: true });
  let open = true;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      helper
        .on("data", (chunk) => {
          if (!open) return;
          controller.enqueue(chunk);
          if ((controller.desiredSize ?? 0) <= 0) helper.pause();
        })
        .on("error", (error) => {
          if (!open) return;
          open = false;
          controller.error(error);
        })
        .on("end", () => {
          if (!open) return;
          open = false;
          controller.close();
        });
    },
    pull() {
      helper.resume();
    },
    cancel() {
      open = false;
      helper.pause();
    },
  });
}

function hasRegularFile(directoryFd: number, name: string): boolean {
  const fd = openFileForReadAt(directoryFd, name);
  if (fd === null) return false;
  try {
    return fstatSync(fd).isFile();
  } finally {
    closeSync(fd);
  }
}

function errorCode(error: unknown): unknown {
  return error && typeof error === "object" && "code" in error ? error.code : null;
}
