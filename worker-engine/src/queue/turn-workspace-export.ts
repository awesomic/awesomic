/**
 * The one-way Files mirror of a project Drive (L3 item 2).
 *
 * On a project VM the Drive is the single source of truth and Files is a
 * function of it. This replaces, for `pvm-` projects, the end-of-turn pull into
 * the host tree and the touched-file sync that `agent-worker.ts` runs today
 * (the region after the provider reply: pull, receipt, `onSuccessfulTurn`).
 * The same refresh runs after each turn, after each Files write (its paths
 * only), at wake and before every destroy. The call sites belong to the turn
 * path and the write-through; this module only reads the Drive and updates
 * Files through an injected store.
 *
 * Rules:
 * - Compare-and-set per row: each row's version id is read before the scan;
 *   a version or a trash lands only while the row still has it.
 * - Trash only after a complete scan of a usable ignore setting, and never
 *   under a linked folder: the scan names it without listing what it holds.
 * - At the scan caps, trash nothing and report the scan incomplete.
 * - A file over the sync cap is never read into Files: its row is compared by
 *   size and mtime, marked stale when they differ, never trashed while present.
 * - Ignored paths are never mirrored and never trashed. Only the project's
 *   own config decides what is ignored; the refresh never edits it (a capped
 *   turn-end listing does, `drive-ignore-add.ts`), and the note never asks
 *   the user to.
 * - A row the bootstrap could not copy to the Drive is never trashed while it
 *   keeps that version; it is reported as not on the project computer.
 * - Nor is another file at its path written into it: the Drive holding one of
 *   the row's older saves is left for the owed copy to replace, and a row whose
 *   only save never reached the Drive moves to the next free name, so the Drive
 *   file there gets a row of its own (`isUnplacedFirstSave`).
 * - Nothing runs until the mounted Drive finished its one-time bootstrap.
 */

import { createHash } from "node:crypto";
import { mimeFromPath } from "@/agent/mime-detect.ts";
import { type AddedIgnoreEntries, addedIgnoreEntriesMessage } from "@/agent/project-ignore-add.ts";
import { isIgnoredWorkspacePath } from "@/agent/workspace.ts";
import {
  DEFAULT_WORKSPACE_FILE_MAX_BYTES,
  GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES,
  maxWorkspaceFileBytes,
} from "@/agent/workspace-file-limits.ts";
import { fileNameCandidates } from "@/api/routes/files-helpers.ts";
import { MAX_BRIDGE_DIRECTORIES, MAX_BRIDGE_SCANNED_ENTRIES } from "@/sandbox/bridge-limits.ts";
import { loadDriveIgnoreRules } from "@/sandbox/drive-runtime-config.ts";
import {
  isUnderLinkedFolder,
  PathRefusedError,
  PROJECT_DRIVE_INLINE_READ_MAX_BYTES,
  type ProjectDriveAccess,
  type ProjectDriveLease,
  parseProjectDrivePath,
} from "@/sandbox/project-drive-access.ts";
import { runInLanes } from "@/shared/run-in-lanes.ts";
import { isSafePathSegment } from "@/workspace-rollout/workspace-project-files-projection.ts";

/** Copy for Drive files Files was not permitted to read: an `ignore` entry would not help, so none is suggested. */
export function filesUnreadableMessage(paths: readonly string[]): string {
  const count = paths.length === 1 ? "1 file" : `${paths.length} files`;
  return `Files couldn't read ${count} (permissions), so nothing was removed from Files and the latest version stays on the project computer only: ${listedPaths(paths)}.`;
}

/**
 * The turn-end mirror note, or null: the entries Studio added to the project's
 * ignore, a config Studio could not apply (it then ignores nothing), files
 * Files was not permitted to read, or files over the size cap. A capped scan
 * Studio could not shrink says nothing here: the user is never asked to edit
 * `ignore`, and the Files-page banner already says Files may be behind.
 * Generated folders the mirror copied within its caps say nothing either:
 * they are the user's data, and a note on every turn that touches them is noise.
 */
export function filesMirrorNotice(
  result: Pick<
    FilesMirrorRefreshResult,
    "ignoreWarnings" | "ignoreUsable" | "tooLargePaths" | "stalePaths" | "unreadablePaths"
  >,
  added: AddedIgnoreEntries | null = null,
): string | null {
  const notes: string[] = [];
  if (added) notes.push(addedIgnoreEntriesMessage(added));
  if (result.ignoreWarnings.length > 0) {
    const consequence = result.ignoreUsable ? "" : " Until it's fixed, Files copies everything.";
    notes.push(`Files couldn't use your ignore setting: ${result.ignoreWarnings.join("; ")}.${consequence}`);
  }
  if (result.unreadablePaths.length > 0) notes.push(filesUnreadableMessage(result.unreadablePaths));
  const tooLarge = [...result.tooLargePaths, ...result.stalePaths];
  if (tooLarge.length > 0) notes.push(filesTooLargeMessage(tooLarge));
  return notes.length > 0 ? notes.join(" ") : null;
}

/** At most this many paths are named; the rest are counted. */
const MAX_LISTED_TOO_LARGE_PATHS = 5;

/** The first paths in backticks, the rest counted; every Files note that names paths lists them so. */
export function listedPaths(paths: readonly string[]): string {
  const listed = paths
    .slice(0, MAX_LISTED_TOO_LARGE_PATHS)
    .map((path) => `\`${path}\``)
    .join(", ");
  const more =
    paths.length > MAX_LISTED_TOO_LARGE_PATHS ? ` and ${paths.length - MAX_LISTED_TOO_LARGE_PATHS} more` : "";
  return `${listed}${more}`;
}

/** The Files size limit in words, as every note that names it says it. */
export function filesSizeLimitText(): string {
  const mb = (bytes: number) => Math.round(bytes / (1024 * 1024));
  return `the Files size limit (${mb(DEFAULT_WORKSPACE_FILE_MAX_BYTES)} MB, ${mb(GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES)} MB for videos)`;
}

/** Copy for Drive files over the Files size cap: new ones Files never holds, changed ones it holds an old copy of. */
export function filesTooLargeMessage(paths: readonly string[]): string {
  const count = paths.length === 1 ? "1 file is" : `${paths.length} files are`;
  return `${count} over ${filesSizeLimitText()}, so the latest version stays on the project computer only: ${listedPaths(paths)}.`;
}
/** Copy for a row whose Drive file changed but is too large to copy (UX item 13). */
export const FILES_MIRROR_STALE_MESSAGE =
  "A newer version of this file is on the project computer. It's too large to copy into Files.";
/** Copy for a row the Drive bootstrap could not copy to the project computer. */
export const FILES_MIRROR_NOT_ON_DRIVE_MESSAGE =
  "This file couldn't be copied to the project computer, so the agent can't see it. It's kept here in Files.";

export type FilesMirrorScope = { kind: "project" } | { kind: "paths"; paths: readonly string[] };

/** Size and mtime the mirror last accepted for an over-cap file, tied to the row version it saw them against. */
export interface FilesMirrorSeen {
  versionId: string | null;
  size: number;
  mtimeMs: number;
}

/** One live Files row as the mirror compares it. */
export interface FilesMirrorRow {
  fileId: string;
  path: string;
  versionId: string | null;
  sizeBytes: number;
  checksum: string | null;
  seen: FilesMirrorSeen | null;
  stale: boolean;
  /** The bootstrap could not copy this version to the Drive: its absence there is not a delete. */
  notOnDrive?: boolean;
  /**
   * The uid that owned the Drive file when the mirror copied this version: a
   * chat's own bytes, mirrored mid-turn by someone else's refresh. Absent for a
   * Files edit or an unknown owner.
   */
  mirroredFromUid?: number;
  /**
   * Other live rows at this exact path (an older flat copy beside the
   * folder-form row, issue #2179). Never copied or matched; trashed with the
   * listed row when the Drive no longer has the path, so a delete leaves no copy.
   */
  shadows?: FilesMirrorShadow[];
}

/** Another live row at a listed row's exact path. */
export interface FilesMirrorShadow {
  fileId: string;
  versionId: string | null;
  sizeBytes: number;
  checksum: string | null;
  /**
   * Like the row's own `notOnDrive`: this copy's save is still owed to the
   * Drive. While the Drive lacks the path that is not a delete; while it holds
   * other bytes, an unplaced first save moves aside to a free name like an owed row.
   */
  notOnDrive: boolean;
}

/** A save at this path, the listed row's or a shadow's, that the bootstrap could not copy is still owed to the Drive. */
export function isPathOwedToDrive(row: Pick<FilesMirrorRow, "notOnDrive" | "shadows">): boolean {
  return row.notOnDrive === true || (row.shadows ?? []).some((shadow) => shadow.notOnDrive);
}

/** The Files side of the mirror. Every write is a compare-and-set on the row's version id. */
export interface FilesMirrorStore {
  /**
   * Live rows under the scope, one per exact path: the row the canonical writer
   * updates there (`pickCanonicalRowPerPath`), others as its `shadows`. Called
   * before the Drive scan; its version ids are the CAS baseline.
   */
  listLiveRows(projectId: string, scope: FilesMirrorScope): Promise<FilesMirrorRow[]>;
  /** sha256 of every version of each file, keyed by file id. */
  listVersionChecksums(projectId: string, fileIds: readonly string[]): Promise<Map<string, string[]>>;
  /** New version (or row) unless the row's version moved; `expectedVersionId: null` means "no live row". */
  writeVersion(input: {
    projectId: string;
    path: string;
    bytes: Uint8Array;
    expectedVersionId: string | null;
    /** The Drive file's owner uid the bytes were read under; recorded as the version's `mirroredFromUid`. */
    ownerUid?: number;
  }): Promise<"written" | "unchanged" | "conflict">;
  /** Soft-delete to Trash unless the row's version moved or it is no longer at the listed `path`. */
  trash(input: {
    projectId: string;
    fileId: string;
    path: string;
    expectedVersionId: string | null;
  }): Promise<"trashed" | "conflict">;
  /**
   * Give the row the Drive's exact-case `path` (a case-only rename on the
   * Drive) unless the row's version moved. Folders on the path follow.
   */
  renameRow(input: {
    projectId: string;
    fileId: string;
    expectedVersionId: string | null;
    path: string;
  }): Promise<"renamed" | "conflict">;
  /**
   * Move a row still at `path` and at its version to `to`, a name in the same
   * folder already free on the Drive; "taken" when a Files row there holds it
   * (ignoring case). Only for a row whose bytes never reached the Drive
   * (`isUnplacedFirstSave`).
   */
  renameToFreeName(input: {
    projectId: string;
    fileId: string;
    expectedVersionId: string | null;
    path: string;
    to: string;
  }): Promise<"renamed" | "taken" | "conflict">;
  /** Record an over-cap file's accepted size/mtime and stale flag unless the row's version moved. */
  recordOverCap(input: {
    projectId: string;
    fileId: string;
    expectedVersionId: string | null;
    seen: FilesMirrorSeen | null;
    stale: boolean;
  }): Promise<"recorded" | "conflict">;
}

export interface FilesMirrorRefreshInput {
  lease: ProjectDriveLease;
  access: Pick<ProjectDriveAccess, "readBootstrappedDriveId">;
  store: FilesMirrorStore;
  scope: FilesMirrorScope;
  /** Best-effort `project_file_ready` hint with every changed path. */
  publishChanged?: (paths: string[]) => Promise<void>;
  /** Test seam; production uses the bridge caps. */
  limits?: { maxEntries: number; maxDirectories: number };
  /** Stops the refresh between batches (a bounded backlog refresh, a timed-out pre-destroy refresh). */
  signal?: AbortSignal;
  /** Revalidates that this Drive still owns Files immediately before every mirror mutation. */
  assertWritable?: () => Promise<void>;
}

export interface FilesMirrorRefreshResult {
  status: "not_bootstrapped" | "refreshed";
  /** The whole requested non-ignored tree was listed. */
  complete: boolean;
  /** True when nothing was trashed because the scan was incomplete or the ignore setting unusable. */
  trashSkipped: boolean;
  writtenPaths: string[];
  trashedPaths: string[];
  stalePaths: string[];
  /** Drive files over the Files size cap that have no row: they stay on the project computer only. */
  tooLargePaths: string[];
  /** Rows the bootstrap could not copy to the Drive; kept in Files, never trashed. */
  notOnDrivePaths: string[];
  /**
   * Rows a concurrent writer kept moving after the scan started. Files may
   * lag the Drive on them, so a refresh with any is not caught up
   * (`isFilesMirrorCaughtUp`).
   */
  conflictPaths: string[];
  /**
   * Drive files Files cannot hold: Files names are unique ignoring case
   * (`idx_project_files_unique_name`), so of `README.md` and `readme.md` one
   * is kept (the one Files already has, else the first in byte order) and the
   * others are listed here, as is any name with a segment `isSafePathSegment`
   * refuses.
   */
  skippedPaths: string[];
  /** Drive files (and `dir/` folders) the scan was not permitted to read; never trashed, named in the note. */
  unreadablePaths: string[];
  /** Why the project's ignore setting, or one of its entries, was not applied. */
  ignoreWarnings: string[];
  /** False when the project's ignore setting could not be applied at all (then nothing is ignored or trashed). */
  ignoreUsable: boolean;
}

/**
 * Files equals the Drive under the refreshed scope: the scan listed all of it
 * and no row was left behind a concurrent writer.
 */
export function isFilesMirrorCaughtUp(result: Pick<FilesMirrorRefreshResult, "complete" | "conflictPaths">): boolean {
  return result.complete && result.conflictPaths.length === 0;
}

/**
 * The row's only save is still owed to the Drive, so it was never there: a
 * different Drive file at its path is another file (an agent's), never a newer
 * edit of this one. `versionShas` are the sha256 of every save of the row.
 */
export function isUnplacedFirstSave(
  row: Pick<FilesMirrorRow, "notOnDrive" | "checksum">,
  versionShas: Iterable<string>,
): boolean {
  return row.notOnDrive === true && row.checksum !== null && [...versionShas].every((sha) => sha === row.checksum);
}

/**
 * The Drive file is not proven to be the row's current bytes: only an equal
 * sha256 proves it, never an equal size. Hash a file of the row's size first
 * (`scanDriveFile`); one left unhashed is another file.
 */
export function holdsOtherBytes(row: Pick<FilesMirrorRow, "checksum">, drive: { sha256: string | null }): boolean {
  return drive.sha256 === null || drive.sha256 !== row.checksum?.toLowerCase();
}

/**
 * The Drive file at `path` (lowercase sha256), or null when none is there. It
 * is hashed up to `sizeBytes` too, so a file of an owed row's size is always
 * hashed, however far over the scan's usual hash cap.
 */
export async function scanDriveFile(
  lease: ProjectDriveLease,
  path: string,
  sizeBytes: number,
  signal?: AbortSignal,
): Promise<{ sha256: string | null; size: number } | null> {
  const scan = await lease.scan({
    paths: [path],
    ignore: [],
    maxEntries: 1,
    maxDirectories: 1,
    hashMaxBytes: Math.max(GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES, sizeBytes),
    ...(signal ? { signal } : {}),
  });
  const entry = scan.entries.find((candidate) => candidate.path === path && candidate.kind === "file");
  return entry ? { sha256: entry.sha256?.toLowerCase() ?? null, size: entry.size } : null;
}

/**
 * Whether anything is at this one Drive path: "unknown" when the probe cannot
 * tell (a linked folder there, a refused path, a VM error).
 */
export async function probeDrivePath(
  lease: ProjectDriveLease,
  path: string,
  signal?: AbortSignal,
): Promise<"free" | "taken" | "unknown"> {
  try {
    const scan = await lease.scan({
      paths: [path],
      ignore: [],
      maxEntries: 1,
      maxDirectories: 1,
      hashMaxBytes: -1,
      ...(signal ? { signal } : {}),
    });
    if (scan.entries.length > 0) return "taken";
    return scan.complete && !isUnderLinkedFolder(path, scan.linkedFolders) ? "free" : "unknown";
  } catch (error) {
    if (signal?.aborted) throw error;
    return "unknown";
  }
}

/**
 * Move an owed row aside to the first `name (n).ext` free both in Files and on
 * the Drive, probing one Drive path per name: a listing of the folder can hit
 * its caps (the top level is the whole Drive), a probe cannot. Null when no
 * name could be settled (a probe that cannot tell, a row that moved, every
 * name taken): the caller records a conflict, so nothing is dropped silently.
 */
async function moveToFreeName(
  lease: ProjectDriveLease,
  store: FilesMirrorStore,
  projectId: string,
  row: Pick<FilesMirrorRow, "fileId" | "versionId" | "path">,
  signal?: AbortSignal,
  assertWritable?: () => Promise<void>,
): Promise<string | null> {
  const slash = row.path.lastIndexOf("/");
  const folder = row.path.slice(0, slash + 1);
  const names = fileNameCandidates(row.path.slice(slash + 1));
  names.next(); // The row's own name is the one the Drive file holds.
  for (const name of names) {
    const to = `${folder}${name}`;
    const onDrive = await probeDrivePath(lease, to, signal);
    if (onDrive === "taken") continue;
    if (onDrive === "unknown") return null;
    await assertWritable?.();
    const moved = await store.renameToFreeName({
      projectId,
      fileId: row.fileId,
      expectedVersionId: row.versionId,
      path: row.path,
      to,
    });
    if (moved === "renamed") return to;
    if (moved === "conflict") return null;
  }
  return null;
}

/** Files names are unique ignoring case; this groups the Drive paths one row can stand for. */
const caseKey = (path: string) => path.toLowerCase();

function scopePaths(scope: FilesMirrorScope): string[] | undefined {
  if (scope.kind === "project") return undefined;
  return scope.paths.filter((path) => {
    try {
      return parseProjectDrivePath(path) === path;
    } catch (error) {
      if (error instanceof PathRefusedError) return false;
      throw error;
    }
  });
}

export async function refreshFilesMirror(input: FilesMirrorRefreshInput): Promise<FilesMirrorRefreshResult> {
  const { lease, store } = input;
  const projectId = lease.projectId;
  const result: FilesMirrorRefreshResult = {
    status: "refreshed",
    complete: false,
    trashSkipped: true,
    writtenPaths: [],
    trashedPaths: [],
    stalePaths: [],
    tooLargePaths: [],
    notOnDrivePaths: [],
    conflictPaths: [],
    skippedPaths: [],
    unreadablePaths: [],
    ignoreWarnings: [],
    ignoreUsable: true,
  };
  if ((await input.access.readBootstrappedDriveId(projectId)) !== lease.driveId) {
    return { ...result, status: "not_bootstrapped" };
  }
  const paths = scopePaths(input.scope);
  if (paths?.length === 0) return { ...result, complete: true, trashSkipped: false };
  const ignore = await loadDriveIgnoreRules(lease);
  result.ignoreWarnings = ignore.warnings;
  result.ignoreUsable = ignore.usable;
  const rows = await store.listLiveRows(projectId, input.scope);
  // The first row per case key: rows come canonical-first, so a case variant never wins over it.
  const rowsByCase = new Map<string, FilesMirrorRow>();
  for (const row of rows) if (!rowsByCase.has(caseKey(row.path))) rowsByCase.set(caseKey(row.path), row);
  const scan = await lease.scan({
    ...(paths ? { paths } : {}),
    ignore: ignore.rules,
    maxEntries: input.limits?.maxEntries ?? MAX_BRIDGE_SCANNED_ENTRIES,
    maxDirectories: input.limits?.maxDirectories ?? MAX_BRIDGE_DIRECTORIES,
    hashMaxBytes: GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES,
  });
  result.complete = scan.complete;
  result.unreadablePaths = scan.unreadablePaths ?? [];

  const matched = new Set<string>();
  const files = scan.entries.filter((entry) => {
    if (entry.kind !== "file" || isIgnoredWorkspacePath(entry.path, ignore.rules)) return false;
    // A Files row must project back onto the next chat's computer; a name it
    // cannot (`a\b.txt`) would stop every chat in the project from starting.
    if (entry.path.split("/").every(isSafePathSegment)) return true;
    result.skippedPaths.push(entry.path);
    return false;
  });
  const writes: PendingWrite[] = [];
  // One read for every owed row in scope (rows still waiting for the Drive are few).
  const owedIds = rows.flatMap((row) =>
    [row, ...(row.shadows ?? [])].filter((owed) => owed.notOnDrive).map((owed) => owed.fileId),
  );
  const owedSaves = owedIds.length > 0 ? await store.listVersionChecksums(projectId, owedIds) : new Map();
  for (const entry of keepOnePerCase(files, rowsByCase, result.skippedPaths)) {
    let row = rowsByCase.get(caseKey(entry.path)) ?? null;
    if (row) matched.add(row.fileId);
    // Too big for this scan to hash, a file of the owed row's size is hashed on its own: equal size is not equal bytes.
    const owedHere = row ? [row, ...(row.shadows ?? [])].filter((owed) => owed.notOnDrive) : [];
    const drive =
      entry.sha256 === null && owedHere.some((owed) => owed.sizeBytes === entry.size)
        ? ((await scanDriveFile(lease, entry.path, entry.size, input.signal)) ?? entry)
        : entry;
    // An older copy at the path whose save never reached the Drive: settled like an owed row below.
    for (const shadow of row?.shadows ?? []) {
      if (!row || !shadow.notOnDrive || !holdsOtherBytes(shadow, drive)) continue;
      const saves: string[] = owedSaves.get(shadow.fileId) ?? [];
      if (!isUnplacedFirstSave(shadow, saves)) {
        // A copy with history: the owed copy lane settles it (replaces an older save of it, or drops the mark).
        result.notOnDrivePaths.push(row.path);
        continue;
      }
      const moved = await moveToFreeName(
        lease,
        store,
        projectId,
        { ...shadow, path: row.path },
        input.signal,
        input.assertWritable,
      );
      if (moved === null) result.conflictPaths.push(entry.path);
      else result.writtenPaths.push(moved);
    }
    if (row?.notOnDrive && holdsOtherBytes(row, drive)) {
      const saves: string[] = owedSaves.get(row.fileId) ?? [];
      // The Drive still holds an older save of the row: the owed copy puts the newer one over it.
      if (drive.sha256 !== null && saves.includes(drive.sha256)) {
        result.notOnDrivePaths.push(row.path);
        continue;
      }
      if (isUnplacedFirstSave(row, saves)) {
        const moved = await moveToFreeName(lease, store, projectId, row, input.signal, input.assertWritable);
        if (moved === null) {
          result.conflictPaths.push(entry.path);
          continue;
        }
        result.writtenPaths.push(moved);
        row = null;
      }
    }
    if (row && row.path !== entry.path) {
      // A case-only rename on the Drive: the row follows it, keeping its history.
      await input.assertWritable?.();
      const renamed = await store.renameRow({
        projectId,
        fileId: row.fileId,
        expectedVersionId: row.versionId,
        path: entry.path,
      });
      if (renamed === "conflict") {
        result.conflictPaths.push(entry.path);
        continue;
      }
      result.writtenPaths.push(entry.path);
      row = { ...row, path: entry.path };
    }
    const cap = maxWorkspaceFileBytes({ path: entry.path, mimeType: mimeFromPath(entry.path) });
    if (entry.size > cap || entry.sha256 === null) {
      if (row) await mirrorOverCapRow(store, projectId, row, entry, result, input.assertWritable);
      else result.tooLargePaths.push(entry.path);
      continue;
    }
    if (row && row.checksum === entry.sha256) continue;
    writes.push({ path: entry.path, cap, size: entry.size, row, owner: { uid: entry.ownerUid, sha256: entry.sha256 } });
  }
  await writeBatchesFromDrive(input, writes, result);

  result.trashSkipped = !scan.complete || !ignore.usable;
  if (!result.trashSkipped) {
    const gone = rows.filter(
      (row) =>
        !matched.has(row.fileId) &&
        !isIgnoredWorkspacePath(row.path, ignore.rules) &&
        !isUnderLinkedFolder(row.path, scan.linkedFolders),
    );
    // The path's absence on the Drive is not a delete while a save at it is still owed there: nothing at it is trashed.
    for (const row of gone) if (isPathOwedToDrive(row)) result.notOnDrivePaths.push(row.path);
    await runInLanes(
      gone.filter((row) => !isPathOwedToDrive(row)),
      MIRROR_CONCURRENCY,
      async (row) => {
        await input.assertWritable?.();
        const trashed = await store.trash({
          projectId,
          fileId: row.fileId,
          path: row.path,
          expectedVersionId: row.versionId,
        });
        (trashed === "trashed" ? result.trashedPaths : result.conflictPaths).push(row.path);
        if (trashed !== "trashed") return;
        // The path is gone from the Drive: an older copy at it goes too, or it would stand in for the file.
        for (const shadow of row.shadows ?? []) {
          await input.assertWritable?.();
          const shadowTrashed = await store.trash({
            projectId,
            fileId: shadow.fileId,
            path: row.path,
            expectedVersionId: shadow.versionId,
          });
          if (shadowTrashed !== "trashed") result.conflictPaths.push(row.path);
        }
      },
      input.signal,
    );
  }
  // Lanes finish in any order; callers and the receipt read the paths sorted, each once (a rename then a write).
  result.writtenPaths = [...new Set(result.writtenPaths)].sort();
  // A row and its older copy can both report one path.
  result.notOnDrivePaths = [...new Set(result.notOnDrivePaths)];
  result.trashedPaths.sort();
  result.conflictPaths.sort();

  const changed = [...result.writtenPaths, ...result.trashedPaths];
  if (changed.length > 0) await input.publishChanged?.(changed).catch(() => undefined);
  return result;
}

/**
 * A concurrent Files save or settlement moved the row: re-read both sides and
 * compare-and-set again, up to this many writes. Twenty chats can settle one
 * busy path at once, so one retry is not enough to converge.
 */
const MIRROR_WRITE_ATTEMPTS = 5;

/** Most files one VM command reads for the mirror, and the most bytes it carries inline. */
export const MIRROR_READ_BATCH_FILES = 64;
export const MIRROR_READ_BATCH_BYTES = PROJECT_DRIVE_INLINE_READ_MAX_BYTES;
/** Batches (each one VM read, then its Files writes) and trashes in flight at once; the bootstrap copies with as many. */
export const MIRROR_CONCURRENCY = 8;

interface PendingWrite {
  path: string;
  cap: number;
  size: number;
  row: FilesMirrorRow | null;
  /** The Drive file's owner uid in the scan, and the bytes (sha256) it owned. */
  owner: ScannedOwner;
}

interface ScannedOwner {
  uid: number | undefined;
  sha256: string;
}

/**
 * The writes in batches small enough for one VM read each, and enough of them
 * to keep every lane busy: 100 files are 8 reads of 13, 1,000 are 16 of 64.
 */
export function mirrorReadBatches<T extends { size: number }>(writes: readonly T[]): T[][] {
  const perBatch = Math.min(MIRROR_READ_BATCH_FILES, Math.max(1, Math.ceil(writes.length / MIRROR_CONCURRENCY)));
  const batches: T[][] = [];
  let batch: T[] = [];
  let bytes = 0;
  for (const write of writes) {
    if (batch.length > 0 && (batch.length >= perBatch || bytes + write.size > MIRROR_READ_BATCH_BYTES)) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(write);
    bytes += write.size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

/**
 * Each batch is one VM read, then its Files versions one by one;
 * `MIRROR_CONCURRENCY` batches at once. A file over the batch byte budget (a
 * video of 8-512 MiB) is read alone with `lease.readFile`, after the batches,
 * one at a time: the lease exports it raw instead of as base64, and eight lanes
 * of such files would hold several of them at once. Peak read bytes held are
 * therefore the larger of `MIRROR_CONCURRENCY` lanes of one batch plus one
 * conflict re-read each (2 x 8 MiB x 8 = 128 MiB) and one file at its cap,
 * twice only while a conflict re-reads it (at most 2 x 512 MiB).
 */
async function writeBatchesFromDrive(
  input: FilesMirrorRefreshInput,
  writes: readonly PendingWrite[],
  result: FilesMirrorRefreshResult,
): Promise<void> {
  const writeRead = async (batch: readonly PendingWrite[], read: ReadonlyMap<string, Uint8Array | null>) => {
    for (const { path, cap, row, owner } of batch) {
      input.signal?.throwIfAborted();
      const written = await writeFromDrive(input, path, cap, row, read.get(path) ?? null, owner);
      if (written === "written") result.writtenPaths.push(path);
      if (written === "conflict") result.conflictPaths.push(path);
    }
  };
  const oversized = writes.filter((write) => write.size > MIRROR_READ_BATCH_BYTES);
  const batched = writes.filter((write) => write.size <= MIRROR_READ_BATCH_BYTES);
  await runInLanes(
    mirrorReadBatches(batched),
    MIRROR_CONCURRENCY,
    async (batch) =>
      writeRead(batch, await input.lease.readFiles(batch.map(({ path, cap }) => ({ path, maxBytes: cap })))),
    input.signal,
  );
  await runInLanes(
    oversized,
    1,
    async (write) =>
      writeRead([write], new Map([[write.path, await input.lease.readFile(write.path, { maxBytes: write.cap })]])),
    input.signal,
  );
}

/**
 * Write the Drive's bytes of `path` (read by its batch) as the row's next
 * version. On a conflict (another writer moved the row after this refresh
 * read it) the Drive bytes and the row are read again and the write retried
 * until Files holds the Drive's current bytes. A path still in conflict after
 * the last attempt is reported in `conflictPaths`, which keeps the mirror
 * marked incomplete (`files_mirror_incomplete`) until a later whole-project
 * refresh heals it. Null bytes (gone, or grown past the cap since the scan)
 * write nothing; the next scan decides the path.
 */
async function writeFromDrive(
  input: FilesMirrorRefreshInput,
  path: string,
  cap: number,
  scannedRow: FilesMirrorRow | null,
  scannedBytes: Uint8Array | null,
  scannedOwner: ScannedOwner,
): Promise<"written" | "unchanged" | "conflict" | "absent"> {
  const projectId = input.lease.projectId;
  let row = scannedRow;
  let bytes = scannedBytes;
  for (let attempt = 1; ; attempt++) {
    if (bytes === null) return "absent";
    const sha = createHash("sha256").update(bytes).digest("hex");
    if (attempt > 1 && row?.checksum === sha) return "unchanged";
    // The owner was listed by the scan, the bytes read after it: they are that owner's only
    // while they are still the bytes the scan hashed. Otherwise the writer is unknown.
    const ownerUid = sha === scannedOwner.sha256 ? scannedOwner.uid : undefined;
    await input.assertWritable?.();
    const written = await input.store.writeVersion({
      projectId,
      path,
      bytes,
      expectedVersionId: row?.versionId ?? null,
      ...(ownerUid === undefined ? {} : { ownerUid }),
    });
    if (written !== "conflict" || attempt >= MIRROR_WRITE_ATTEMPTS) return written;
    const fresh = await input.store.listLiveRows(projectId, { kind: "paths", paths: [path] });
    row = fresh.find((candidate) => caseKey(candidate.path) === caseKey(path)) ?? null;
    bytes = await input.lease.readFile(path, { maxBytes: cap });
  }
}

/**
 * One Drive file per case-insensitive path, deterministically: the variant
 * Files already holds exactly, else the first in byte order. Every other
 * variant goes to `skipped`, so the row never flips between them.
 */
function keepOnePerCase<T extends { path: string }>(
  entries: readonly T[],
  rowsByCase: ReadonlyMap<string, FilesMirrorRow>,
  skipped: string[],
): T[] {
  const kept = new Map<string, T>();
  for (const entry of [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const group = caseKey(entry.path);
    const current = kept.get(group);
    if (!current) {
      kept.set(group, entry);
      continue;
    }
    if (rowsByCase.get(group)?.path === entry.path) {
      skipped.push(current.path);
      kept.set(group, entry);
    } else {
      skipped.push(entry.path);
    }
  }
  return [...kept.values()];
}

async function mirrorOverCapRow(
  store: FilesMirrorStore,
  projectId: string,
  row: FilesMirrorRow,
  entry: { path: string; size: number; mtimeMs: number },
  result: FilesMirrorRefreshResult,
  assertWritable?: () => Promise<void>,
): Promise<void> {
  // A baseline recorded against an older version no longer applies: the row was rewritten since.
  const baseline = row.seen && row.seen.versionId === row.versionId ? row.seen : null;
  const stale = baseline
    ? baseline.size !== entry.size || baseline.mtimeMs !== entry.mtimeMs
    : entry.size !== row.sizeBytes;
  if (stale) result.stalePaths.push(entry.path);
  // Stale keeps the old baseline so an unchanged Drive file stays stale until a write brings the row back in line.
  const seen = stale || baseline ? baseline : { versionId: row.versionId, size: entry.size, mtimeMs: entry.mtimeMs };
  if (stale === row.stale && seen === baseline) return;
  await assertWritable?.();
  const recorded = await store.recordOverCap({
    projectId,
    fileId: row.fileId,
    expectedVersionId: row.versionId,
    seen,
    stale,
  });
  if (recorded === "conflict") result.conflictPaths.push(entry.path);
}
