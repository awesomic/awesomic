/**
 * The conditional-save steps of `PUT /agent/sessions/:id/files/<rel>` that run
 * inside its transaction: the file's save lock, the `If-Match` check on a Drive
 * project, placing the staged Drive bytes, and writing a host-tree file only
 * over what was read. The route keeps the session, authorization and rollback
 * steps; the header itself is parsed by `agent-cwd-write-precondition.ts`.
 */

import {
  DirectoryBoundFileSupersededError,
  type DirectoryBoundRegularFileStat,
  type DirectoryIdentity,
  readFileAtBoundedResult,
  replaceFileInDirectoryIfBoundWithIdentity,
  unlinkFileAt,
  writeFileExclusiveInDirectoryAt,
} from "@/agent/directory-fd.ts";
import type { PgPool } from "@/db/pool.ts";
import { listOlderVersionDigests } from "@/project-files/drive-mirror-files-store.ts";
import {
  type FilesDriveWrite,
  listDriveExpectedPaths,
  readUnmirroredDriveFile,
} from "@/project-files/drive-write-through.ts";
import { fileOpenForWriting } from "@/project-files/open-file-writers.ts";
import { findLiveProjectFilesAtPath } from "@/project-files/project-file-path.ts";
import { lockProjectFilePath } from "@/project-files/project-file-path-lock.ts";
import { createProjectTreeFilesSource } from "@/project-files/project-tree-files-source.ts";
import { PROJECT_DRIVE_INLINE_READ_MAX_BYTES, type ProjectDriveLease } from "@/sandbox/project-drive-access.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { assertWritePrecondition, fileContentHash, sessionFileChangedError } from "./agent-cwd-write-precondition.ts";

type Queryable = Pick<PgPool, "query">;

/**
 * Every chat of a project writes the one project tree, each under its own task
 * lock. Every save takes the file's own write lock before touching any bytes —
 * in the order the Files upsert takes it (the project row, then the path) — and
 * holds it through its commit, so a conditional save's check and write are one
 * step and no other chat's save lands between them.
 */
export async function lockSessionFileForSave(client: Queryable, projectId: string, path: string): Promise<void> {
  await client.query(`SELECT id FROM projects WHERE id = $1 FOR KEY SHARE`, [projectId]);
  await lockProjectFilePath(client, projectId, path);
}

/**
 * How a save's staged bytes become the file on the Drive: over whatever is
 * there (an unconditional save), only over the bytes the save read
 * (`unless-changed`), or — for a Files version still owed to the Drive, which
 * the Drive never received — only where the Drive has no file, the bytes read,
 * or one of the file's Files saves from before its current one, the rule the
 * owed copy itself follows (`absent-or-known`, read bytes first): anything
 * else there is another chat's newer write.
 */
export type DrivePlacement =
  | { kind: "replace" }
  | { kind: "unless-changed"; sha256: string }
  | { kind: "absent-or-known"; sha256: string; olderSha256s: readonly string[]; maxBytes: number };

/**
 * Check a conditional save on a Drive project, under the save lock, and say
 * how its Drive placement must be made.
 *
 * The bytes a reader of this file got are the live Files row's; a Files editor
 * save serializes on that row rather than the path, so the rows are locked too
 * before comparing. The Drive is the tree agents write, and another chat's
 * agent can change it before Files mirrors that, so the placement stays
 * conditional: on the same bytes wherever the mirror expects this file on the
 * Drive, and on no file or a known version of it for a version still owed there.
 *
 * A path Files holds no row for yet is read off the Drive (`readUnmirroredDriveFile`,
 * through the save's own open lease), the same copy a reader of it got, and the
 * placement lands only while the Drive still holds those bytes.
 *
 * Throws the 412 when the copy a reader gets is not the bytes read.
 */
export async function checkDriveProjectSave(
  client: Queryable,
  storage: Pick<StorageDriver, "head" | "getStream">,
  input: {
    projectId: string;
    path: string;
    ifMatch: string;
    maxBytes: number;
    drive: Pick<ProjectDriveLease, "readFile" | "readFiles"> | null;
  },
): Promise<DrivePlacement> {
  const { projectId, path, ifMatch, maxBytes, drive } = input;
  const rows = await findLiveProjectFilesAtPath(client, projectId, path);
  if (rows.length === 0 && drive) {
    const read = Math.min(maxBytes, PROJECT_DRIVE_INLINE_READ_MAX_BYTES);
    assertWritePrecondition(ifMatch, await readUnmirroredDriveFile(drive, path, read));
    return { kind: "unless-changed", sha256: ifMatch };
  }
  const currentVersions = new Map<string, string | null>();
  for (const row of rows) {
    const locked = await client.query<{ current_version_id: string | null }>(
      `SELECT current_version_id FROM project_files WHERE id = $1 FOR UPDATE`,
      [row.id],
    );
    currentVersions.set(row.id, locked.rows[0]?.current_version_id ?? null);
  }
  assertWritePrecondition(ifMatch, await createProjectTreeFilesSource(client, storage, projectId).read(path, maxBytes));
  for (const row of rows) {
    if ((await listDriveExpectedPaths(client, projectId, row.id)).includes(path)) {
      return { kind: "unless-changed", sha256: ifMatch };
    }
  }
  // The owed copy's own rule: only the row's saves from before its current one.
  const older = new Set<string>();
  for (const [fileId, versionId] of currentVersions) {
    for (const digest of await listOlderVersionDigests(client, fileId, versionId)) older.add(digest);
  }
  return { kind: "absent-or-known", sha256: ifMatch, olderSha256s: [...older], maxBytes };
}

/**
 * Where Files stands on the bytes a conditional save off the Drive read, under
 * the save lock: no copy of the path (`absent`), its current copy is those
 * bytes (`held`), or it holds other, newer bytes (`newer`). Only `newer` keeps
 * the save out of Files: the host tree is what this save checked and writes;
 * Files is its version store, which a Files-editor save changes without
 * touching the host, and a newer Files save the caller never saw is not
 * superseded — the save lands in the tree only. The live rows stay locked to
 * the commit, so a Files-editor save (it locks the row) cannot land between
 * this check and the version write.
 */
export type FilesCopyOfRead = "absent" | "held" | "newer";

export async function filesCopyOfRead(
  client: Queryable,
  storage: Pick<StorageDriver, "head" | "getStream">,
  input: { projectId: string; path: string; ifMatch: string; maxBytes: number },
): Promise<FilesCopyOfRead> {
  const { projectId, path, ifMatch, maxBytes } = input;
  const rows = await findLiveProjectFilesAtPath(client, projectId, path);
  if (rows.length === 0) return "absent";
  for (const row of rows) {
    await client.query(`SELECT id FROM project_files WHERE id = $1 FOR UPDATE`, [row.id]);
  }
  const current = await createProjectTreeFilesSource(client, storage, projectId).read(path, maxBytes);
  return current !== null && fileContentHash(current) === ifMatch ? "held" : "newer";
}

/**
 * Make the staged bytes the file on the Drive as `placement` says. Refused on
 * the Drive, it throws the 412: the caller's transaction rolls the Files write
 * back, and the path's refresh brings the newer Drive bytes into Files.
 */
export async function placeSessionFileOnDrive(
  drive: Pick<FilesDriveWrite, "lease" | "placeStaged" | "placeStagedIfUnchanged">,
  input: { temp: string; path: string; placement: DrivePlacement },
): Promise<void> {
  const { temp, path, placement } = input;
  const placed = await place(drive, temp, path, placement);
  if (placed === "changed" || placed === "exists") throw sessionFileChangedError();
  if (placed !== "renamed") throw new Error("Staged Drive bytes disappeared before placement");
}

async function place(
  drive: Pick<FilesDriveWrite, "lease" | "placeStaged" | "placeStagedIfUnchanged">,
  temp: string,
  path: string,
  placement: DrivePlacement,
): Promise<"renamed" | "exists" | "absent" | "changed"> {
  if (placement.kind === "replace") return drive.placeStaged(temp, path, { replace: true });
  if (placement.kind === "unless-changed") return drive.placeStagedIfUnchanged(temp, path, placement.sha256);
  const read = await drive.lease.readFiles([{ path, maxBytes: placement.maxBytes }]).catch(async (error) => {
    // The placements below remove the temp on every outcome; a failed read must too.
    await drive.lease.remove(temp).catch(() => undefined);
    throw error;
  });
  const onDrive = read.get(path) ?? null;
  // Nothing readable there: only a file nobody holds may be placed; anything
  // else (a link, a folder, an oversized file) makes the no-replace refuse.
  if (onDrive === null) return drive.placeStaged(temp, path);
  // A known version is replaced only while it is still those bytes; an unknown
  // one is checked against the bytes read, which it isn't, so it is refused.
  const digest = fileContentHash(onDrive);
  const expected = placement.olderSha256s.includes(digest) ? digest : placement.sha256;
  return drive.placeStagedIfUnchanged(temp, path, expected);
}

/** What a conditional save read from the host tree: the file's inode and bytes, or null when it was missing. */
interface HostFileRead {
  identity: DirectoryIdentity;
  data: Uint8Array;
}

/**
 * Write a conditional save into the host tree only over what it read: create
 * the file only while it is still missing (its reader got the durable copy),
 * or replace it only while it is still the inode and bytes read (the same
 * quarantine-and-verify replace the canonical workspace writer uses). Another
 * chat's agent writes this tree with no lock the route can take; when its
 * write wins, this save is the 412 and their file stays. A writer still holding
 * the file open would keep writing the replaced copy, losing its write, so the
 * save is the 412 then too: asked once the original is quarantined, when no new
 * descriptor can reach it by its name. `readHeldByFiles`: Files' current copy
 * is the bytes read, so a set-aside original is never the only copy of them.
 */
export function writeHostFileIfUnchanged(
  parentFd: number,
  fileName: string,
  read: HostFileRead | null,
  body: Uint8Array,
  readHeldByFiles: boolean,
): DirectoryBoundRegularFileStat {
  // Asked once the original is set aside, where no new descriptor can reach it.
  let written = false;
  const stillWritten = (file: DirectoryIdentity) => {
    written = fileOpenForWriting(file);
    return written;
  };
  try {
    return read === null
      ? writeFileExclusiveInDirectoryAt(parentFd, fileName, body)
      : replaceFileInDirectoryIfBoundWithIdentity(parentFd, fileName, read.identity, read.data, body, { stillWritten });
  } catch (error) {
    if (error instanceof DirectoryBoundFileSupersededError) {
      // Another writer created the page while the original was set aside, and
      // its file holds the name. The refused copy is the caller's own body,
      // which the 412 hands back. The set-aside copy is the version this save
      // read: dropped only when Files holds it, because a writer that appends
      // by name (`cat >> page.html`) created a file holding only its new part,
      // and then the set-aside copy is the only one of the earlier part.
      const dropped = readHeldByFiles ? [error.replacementName, error.quarantineName] : [error.replacementName];
      for (const name of dropped) {
        try {
          if (name) unlinkFileAt(parentFd, name);
        } catch {
          // A copy that cannot be removed stays under its temp name; the save is still refused.
        }
      }
      throw sessionFileChangedError();
    }
    if (written || !hostFileStillAsRead(parentFd, fileName, read)) throw sessionFileChangedError();
    throw error;
  }
}

function hostFileStillAsRead(parentFd: number, fileName: string, read: HostFileRead | null): boolean {
  const now = readFileAtBoundedResult(parentFd, fileName, Number.MAX_SAFE_INTEGER);
  if (read === null) return now.kind === "absent";
  return (
    now.kind === "data" &&
    now.identity.dev === read.identity.dev &&
    now.identity.ino === read.identity.ino &&
    Buffer.compare(now.data, read.data) === 0
  );
}
