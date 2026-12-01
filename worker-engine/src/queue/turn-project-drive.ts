/**
 * A chat's turn on its project's Drive (L3 items 1, 2, 5, 9).
 *
 * The agent works directly on the Drive, the single source of truth, so a turn
 * on a project VM does three things around the provider run:
 * - start: the add-only bootstrap gate (and, on a VM this turn woke, the
 *   preview relaunch and the background backlog refresh), the Files versions
 *   this chat starts from and a listing of the Drive it starts from;
 * - at turn end: which files this chat saved over (the overwrite notice), the
 *   shell edits its tools never reported, then the settlement itself: the
 *   one-way mirror refresh of the touched paths and the site auto-publish from
 *   what it wrote. A capped listing adds the generated folders it met to the
 *   project's ignore (the only place Studio writes it, and the chat says so)
 *   and starts the background whole-project refresh. There is no project save lock and no host copy, so the
 *   chats of one project settle at once.
 */

import { findIgnoreHints } from "@/agent/project-ignore-hint.ts";
import type { TurnTimingMarks } from "@/agent/turn-timing.ts";
import { mergeTurnTouchedFiles, type TurnTouchedFile } from "@/agent/turn-touched-files.ts";
import { type GeneratedVideoArtifact, registerGeneratedVideoDownloads } from "@/agent/video-artifact-manifest.ts";
import { GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES } from "@/agent/workspace-file-limits.ts";
import {
  matchesWorkspaceIgnoreRules,
  NO_WORKSPACE_IGNORE_RULES,
  type WorkspaceIgnoreRules,
} from "@/agent/workspace-ignore-rules.ts";
import {
  buildWorkspaceDeletedByOthersNotice,
  buildWorkspaceOverwriteNotice,
  buildWorkspaceSavedOverByOthersNotice,
  combineWorkspaceTurnNotices,
} from "@/agent/workspace-pull-truncation-notice.ts";
import {
  buildSiteAutoPublishFailureNotice,
  countPublishedSiteUpdates,
  type WorkspaceSyncResult,
} from "@/agent/workspace-sync.ts";
import { vercelChatUserForSession } from "@/sandbox/backends/vercel-chat-principal.ts";
import { MAX_BRIDGE_DIRECTORIES, MAX_BRIDGE_SCANNED_ENTRIES } from "@/sandbox/bridge-limits.ts";
import { addDriveIgnoreEntries, type DriveIgnoreEdit, folderIgnoreHints } from "@/sandbox/drive-ignore-add.ts";
import { DRIVE_BOOTSTRAP_PENDING_MESSAGE, DriveBootstrapPendingError } from "@/sandbox/drive-mirror-bootstrap.ts";
import { loadDriveIgnoreRules } from "@/sandbox/drive-runtime-config.ts";
import { isUnderLinkedFolder, type ProjectDriveLease } from "@/sandbox/project-drive-access.ts";
import { driveHasGitRepository } from "@/sandbox/project-drive-git.ts";
import type { MirrorPublisher, ProjectDriveRuntime } from "@/sandbox/project-drive-runtime.ts";
import { createLogger, type Logger } from "@/shared/logger.ts";
import { runInLanes } from "@/shared/run-in-lanes.ts";
import { drivePageAssetPaths, isExactDrivePath } from "./drive-page-asset-paths.ts";
import {
  type FilesMirrorRow,
  filesMirrorNotice,
  isPathOwedToDrive,
  isUnplacedFirstSave,
  MIRROR_CONCURRENCY,
} from "./turn-workspace-export.ts";

const log = createLogger("turn-project-drive");

export interface ProjectDriveTurn {
  lease: ProjectDriveLease;
  publisher: MirrorPublisher;
  /** Files version of every live row when this chat's turn started. */
  startVersions: ReadonlyMap<string, string | null>;
  /** Files checksum of every live row when this chat's turn started. */
  startChecksums: ReadonlyMap<string, string | null>;
  /**
   * What was on the Drive when this chat's turn started (the shell-edit
   * baseline), or null when that listing failed. The Drive, not Files: files
   * another chat left that Files has not mirrored yet are not this chat's.
   */
  startDrive: DriveListing | null;
  /**
   * The uid this chat's commands run as on the project VM: a file it created
   * or replaced is owned by it. Null when the session has no chat user (the
   * turn end then claims every changed file, as before uids were read).
   */
  chatUid: number | null;
  /** The Drive holds a git repository (the worktree hint). */
  gitRepository: boolean;
  /**
   * The project's ignore rules at turn start: what Files never mirrors, so the
   * turn end need not share it either. Empty when they could not be read.
   */
  ignore: WorkspaceIgnoreRules;
  /** Files rows still owed to the Drive (being copied in the background) and absent from it at turn start. */
  owedPaths: string[];
}

const OWED_NOTE_MAX_PATHS = 20;

/**
 * The turn-start note for files still being copied onto the Drive, so the agent
 * says so honestly instead of meeting a bare "No such file". Empty when none.
 */
export function buildDriveCopyPendingNote(paths: readonly string[]): string {
  if (paths.length === 0) return "";
  const shown = paths.slice(0, OWED_NOTE_MAX_PATHS).map((path) => `- ${path}`);
  if (paths.length > OWED_NOTE_MAX_PATHS) shown.push(`- and ${paths.length - OWED_NOTE_MAX_PATHS} more`);
  return [
    '[Project files still being copied onto this computer. They are saved in the project\'s Files but are not on disk yet, so opening them now fails with "No such file". They arrive in the background; if you need one now, tell the user it is still being copied and to try again in a few minutes.]',
    ...shown,
  ].join("\n");
}

/** A metadata-only listing of the Drive's files. */
export interface DriveListing {
  files: ReadonlyMap<string, DriveListingFile>;
  /** The whole non-ignored tree was listed; only then may a missing file count as deleted. */
  complete: boolean;
}

interface DriveListingFile {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ownerUid?: number;
}

/** One metadata-only listing of the Drive (no file is read or hashed). */
async function listDrive(lease: ProjectDriveLease, ignore: WorkspaceIgnoreRules): Promise<DriveListing> {
  const scan = await lease.scan({
    ignore,
    maxEntries: MAX_BRIDGE_SCANNED_ENTRIES,
    maxDirectories: MAX_BRIDGE_DIRECTORIES,
    hashMaxBytes: -1,
  });
  const files = new Map<string, DriveListingFile>();
  for (const entry of scan.entries) {
    if (entry.kind === "file") {
      const { size, mtimeMs, ctimeMs, ownerUid } = entry;
      files.set(entry.path, { size, mtimeMs, ctimeMs, ...(ownerUid === undefined ? {} : { ownerUid }) });
    }
  }
  return { files, complete: scan.complete };
}

/** Fails the turn before the provider runs when the Drive is not ready; the next attach resumes. */
export async function startProjectDriveTurn(input: {
  runtime: ProjectDriveRuntime;
  projectId: string;
  woke: boolean;
  publisher: MirrorPublisher;
}): Promise<ProjectDriveTurn> {
  const lease = await input.runtime.openTurnLease(input.projectId, input.woke);
  try {
    await input.runtime.prepareTurn(lease, input.publisher);
  } catch (error) {
    if (error instanceof DriveBootstrapPendingError) throw new Error(DRIVE_BOOTSTRAP_PENDING_MESSAGE, { cause: error });
    throw error;
  }
  // Past the gate the rest is independent and runs at once.
  const ignoreRead = loadDriveIgnoreRules(lease).then((loaded) => loaded.rules);
  const [rows, gitRepository, startDrive, ignore] = await Promise.all([
    input.runtime.listLiveRows(input.projectId),
    // On the Drive the host folder is only a cache: the git hint asks the Drive (never throws).
    driveHasGitRepository(lease),
    // Non-essential: without it the turn end mirrors only its tools' paths, and
    // the pre-destroy refresh (owed since `prepareTurn`) brings in the rest.
    ignoreRead
      .then((rules) => listDrive(lease, rules))
      .catch((error) => {
        log.warn("turn-start Drive listing failed; this turn mirrors only its tools' paths", {
          project_id: input.projectId,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }),
    // Non-essential too: without it the turn end shares the whole tree, as before.
    ignoreRead.catch(() => NO_WORKSPACE_IGNORE_RULES),
  ]);
  return {
    lease,
    publisher: input.publisher,
    startVersions: new Map(rows.map((row) => [row.path, row.versionId])),
    startChecksums: new Map(rows.map((row) => [row.path, row.checksum])),
    startDrive,
    chatUid: chatUidForSession(input.publisher.sessionId),
    gitRepository,
    ignore,
    owedPaths: rows.filter((row) => isPathOwedToDrive(row) && !startDrive?.files.has(row.path)).map((row) => row.path),
  };
}

function chatUidForSession(sessionId: string): number | null {
  try {
    return vercelChatUserForSession(sessionId).uid;
  } catch {
    return null;
  }
}

export interface DriveOverwrites {
  /** Saved over another writer's Drive bytes that match no Files version, so no history holds them. */
  overwrittenUnsavedPaths: string[];
  overwrittenDeletedPaths: string[];
  /** This chat's last write was replaced on the Drive by another writer after it (the overwritten side). */
  savedOverByOthersPaths: string[];
  /** This chat changed the file, then another chat or a Files delete removed it (the overwritten side). */
  deletedByOthersPaths: string[];
}

/**
 * Both sides of "last writer wins" for the paths this chat touched.
 * - Overwritten side: the Drive no longer holds the bytes this chat's last
 *   write left (known when the tool carried or reported the whole file), so
 *   another chat or a Files edit saved over it afterwards.
 * - Overwriting side, when the tool reported the bytes each write replaced
 *   (Cursor's write and edit): a write replaced bytes that are neither the
 *   file at turn start nor this chat's own previous write, so another writer
 *   changed it in between and this chat saved over that change. Repeating its
 *   own edits never matches.
 * - Overwriting side otherwise: the Files version changed since this chat's
 *   turn started and this chat deleted the file. A version whose bytes this
 *   chat wrote itself (mirrored by someone else's refresh: a written hash, or
 *   a Drive file this chat's uid owned when the mirror copied it) is not a
 *   conflict.
 * A replaced change that matches a Files version stays in that file's Files
 * history, so it is not reported; a sibling's mid-turn Drive write may never have
 * reached Files.
 */
export function findDriveOverwrites(input: {
  touched: readonly TurnTouchedFile[];
  startVersions: ReadonlyMap<string, string | null>;
  /** Files checksum of each live row at turn start. */
  startChecksums: ReadonlyMap<string, string | null>;
  rowsNow: readonly FilesMirrorRow[];
  /** sha256 of each touched path on the Drive now; absent when the Drive no longer has it. */
  driveNow: ReadonlyMap<string, string | null>;
  /** sha256 of every Files version of each touched path. */
  filesVersionShas: ReadonlyMap<string, ReadonlySet<string>>;
  /** Touched paths whose Drive file this chat's uid owns: its own shell edit (a formatter, `sed -i`) came last. */
  ownedOnDrive?: ReadonlySet<string>;
  /** This chat's uid on the project VM; a Files version mirrored from a Drive file it owned is its own bytes. */
  chatUid?: number | null;
}): DriveOverwrites {
  const rows = new Map(input.rowsNow.map((row) => [row.path, row]));
  const overwrittenUnsavedPaths: string[] = [];
  const overwrittenDeletedPaths: string[] = [];
  const savedOverByOthersPaths: string[] = [];
  const deletedByOthersPaths: string[] = [];
  for (const file of input.touched) {
    if (file.kind === "directory") continue;
    const written = file.writtenSha256 ?? [];
    const last = written.at(-1) ?? null;
    const driveSha = input.driveNow.get(file.path) ?? null;
    if (!file.deleted && last !== null && driveSha !== null && driveSha !== last) {
      if (!input.ownedOnDrive?.has(file.path)) savedOverByOthersPaths.push(file.path);
      continue;
    }
    // This chat wrote the file, it is gone from the Drive, and its Files row,
    // live at turn start, was trashed before this chat's own settlement:
    // another chat's turn end or a Files delete removed it (the later change
    // wins). This chat's own delete leaves the row live until it settles. The
    // Drive listing marks the path deleted for this chat either way.
    if (
      written.length > 0 &&
      input.startVersions.has(file.path) &&
      !rows.has(file.path) &&
      !input.driveNow.has(file.path)
    ) {
      deletedByOthersPaths.push(file.path);
      continue;
    }
    const replaced = file.deleted ? null : replacedAnotherWritersChange(file, input.startChecksums);
    if (replaced !== null) {
      // A replaced Files version stays in the file's Files history: nothing to tell.
      if (!input.filesVersionShas.get(file.path)?.has(replaced)) overwrittenUnsavedPaths.push(file.path);
      continue;
    }
    const row = rows.get(file.path);
    if (!row) continue;
    // A Files row whose bytes never reached the Drive is moved to a free name by the mirror: nothing was saved over.
    if (isUnplacedFirstSave(row, input.filesVersionShas.get(file.path) ?? [])) continue;
    const changedElsewhere =
      !input.startVersions.has(file.path) || input.startVersions.get(file.path) !== row.versionId;
    const ownBytes =
      (row.checksum !== null && written.includes(row.checksum)) ||
      (row.mirroredFromUid !== undefined && row.mirroredFromUid === input.chatUid);
    if (!changedElsewhere || ownBytes) continue;
    if (file.deleted && !input.driveNow.has(file.path)) overwrittenDeletedPaths.push(file.path);
  }
  return {
    overwrittenUnsavedPaths: overwrittenUnsavedPaths.sort(),
    overwrittenDeletedPaths: overwrittenDeletedPaths.sort(),
    savedOverByOthersPaths: savedOverByOthersPaths.sort(),
    deletedByOthersPaths: deletedByOthersPaths.sort(),
  };
}

/**
 * The bytes another writer left that one of this chat's writes replaced, or
 * null: each write's replaced bytes should be the file at turn start (the
 * first write) or this chat's previous write. Unknown bytes on either side
 * decide nothing.
 */
function replacedAnotherWritersChange(
  file: TurnTouchedFile,
  startChecksums: ReadonlyMap<string, string | null>,
): string | null {
  const written = file.writtenSha256 ?? [];
  const replaced = file.replacedSha256 ?? [];
  // A path Files did not list at turn start (ignored, over the cap, new) has no known starting bytes.
  let expected: string | null = startChecksums.get(file.path) ?? null;
  for (let index = 0; index < written.length; index += 1) {
    const before = replaced[index] ?? null;
    if (before !== null && expected !== null && before !== expected) return before;
    expected = written[index] ?? null;
  }
  return null;
}

/**
 * The one turn-end notice of a Drive turn: who saved over whom, then an
 * incomplete mirror. The worker publishes it on its own after the save path,
 * so a degraded or throwing save (a failed site publish, a skipped file)
 * never swallows the overwrite notice.
 */
export function driveTurnEndNotice(overwrites: DriveOverwrites | null, mirrorNotice: string | null): string | null {
  return combineWorkspaceTurnNotices(
    buildWorkspaceSavedOverByOthersNotice(overwrites?.savedOverByOthersPaths ?? []),
    buildWorkspaceDeletedByOthersNotice(overwrites?.deletedByOthersPaths ?? []),
    buildWorkspaceOverwriteNotice(overwrites ?? {}),
    mirrorNotice,
  );
}

/** Read the touched paths' Files rows and Drive bytes now; called before this turn's own save. */
export async function readDriveOverwrites(
  runtime: ProjectDriveRuntime,
  turn: ProjectDriveTurn,
  touched: readonly TurnTouchedFile[],
): Promise<DriveOverwrites> {
  const paths = [...new Set(touched.filter((file) => file.kind !== "directory").map((file) => file.path))];
  if (paths.length === 0) {
    return {
      overwrittenUnsavedPaths: [],
      overwrittenDeletedPaths: [],
      savedOverByOthersPaths: [],
      deletedByOthersPaths: [],
    };
  }
  const ignore = (await loadDriveIgnoreRules(turn.lease)).rules;
  const visible = paths.filter((path) => !matchesWorkspaceIgnoreRules(path, ignore));
  const [rowsNow, scan] = await Promise.all([
    runtime.listLiveRows(turn.lease.projectId, visible),
    turn.lease.scan({
      paths: visible,
      ignore,
      maxEntries: MAX_BRIDGE_SCANNED_ENTRIES,
      maxDirectories: MAX_BRIDGE_DIRECTORIES,
      hashMaxBytes: GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES,
    }),
  ]);
  const driveFiles = scan.entries.filter((entry) => entry.kind === "file");
  const driveNow = new Map(driveFiles.map((entry) => [entry.path, entry.sha256] as const));
  const ownedOnDrive = new Set(
    turn.chatUid === null
      ? []
      : driveFiles.filter((entry) => entry.ownerUid === turn.chatUid).map((entry) => entry.path),
  );
  const versionShas = await runtime.listVersionChecksums(
    turn.lease.projectId,
    rowsNow.map((row) => row.fileId),
  );
  const filesVersionShas = new Map(rowsNow.map((row) => [row.path, new Set(versionShas.get(row.fileId) ?? [])]));
  return findDriveOverwrites({
    touched,
    startVersions: turn.startVersions,
    startChecksums: turn.startChecksums,
    rowsNow,
    driveNow,
    filesVersionShas,
    ownedOnDrive,
    chatUid: turn.chatUid,
  });
}

/**
 * The files this turn changed that its tools never reported: shell edits, a
 * build's output, an `rm`. One metadata-only listing of the Drive (no file is
 * read or hashed) is compared with the listing the turn started from, both
 * taken on the VM's own clock: a new path, a changed size, a changed mtime or
 * a changed ctime is a write. Each time is compared on its own: `cp -p`,
 * `tar x` or `unzip -o` of a same-size file sets an old mtime, and the Drive's
 * ctime may not move on an in-place write, so the later of the two would
 * read unchanged. A starting file the Drive no longer has is a
 * delete, claimed only when both listings are complete. Files this turn never
 * changed are not its own, however far Files lags the Drive. The mirror
 * refresh then decides every path from the Drive itself, so an extra path
 * costs a little work and never a wrong Files row.
 *
 * Chats of one project run at once, each as its own uid, so a changed file
 * owned by another uid (a sibling chat's `next build`, the preview app) is
 * that writer's change, not this turn's: it is only counted in
 * `othersChanged`, and the turn end hands it to the background refresh
 * instead of checking 10k sibling files before this chat can finish. A delete
 * belongs to this turn when the file it removed was its own.
 */
export async function findDriveShellChanges(turn: ProjectDriveTurn): Promise<DriveShellChanges> {
  const start = turn.startDrive;
  if (!start)
    return { files: [], othersChanged: 0, complete: true, capped: false, ignoreHints: [], unreadablePaths: [] };
  const ownedHere = (uid: number | undefined) => turn.chatUid === null || uid === undefined || uid === turn.chatUid;
  const ignore = (await loadDriveIgnoreRules(turn.lease)).rules;
  const scan = await turn.lease.scan({
    ignore,
    maxEntries: MAX_BRIDGE_SCANNED_ENTRIES,
    maxDirectories: MAX_BRIDGE_DIRECTORIES,
    // Metadata only: no file is hashed.
    hashMaxBytes: -1,
  });
  const changed: TurnTouchedFile[] = [];
  let othersChanged = 0;
  const present = new Set<string>();
  const folders: string[] = [];
  for (const entry of scan.entries) {
    if (entry.kind === "directory") folders.push(entry.path);
    if (entry.kind !== "file") continue;
    present.add(entry.path);
    const before = start.files.get(entry.path);
    if (!before || before.size !== entry.size || before.mtimeMs !== entry.mtimeMs || before.ctimeMs !== entry.ctimeMs) {
      if (ownedHere(entry.ownerUid)) changed.push({ path: entry.path, deleted: false });
      else othersChanged += 1;
    }
  }
  if (scan.complete && start.complete) {
    for (const [path, before] of start.files) {
      if (present.has(path) || matchesWorkspaceIgnoreRules(path, ignore)) continue;
      if (isUnderLinkedFolder(path, scan.linkedFolders)) continue;
      if (ownedHere(before.ownerUid)) changed.push({ path, deleted: true });
      else othersChanged += 1;
    }
  }
  const complete = scan.complete && start.complete;
  const capped = scan.capped === true;
  return {
    files: changed,
    othersChanged,
    complete,
    capped,
    ignoreHints: capped ? findIgnoreHints([...present], folders) : [],
    unreadablePaths: scan.unreadablePaths ?? [],
  };
}

/** The shell edits of a turn and whether the listings that found them covered the whole Drive. */
export interface DriveShellChanges {
  /** This turn's own shell edits. */
  files: TurnTouchedFile[];
  /** Changed files another uid owns (a sibling chat, the preview app); the background refresh takes them. */
  othersChanged: number;
  /**
   * Both listings covered the whole non-ignored tree. An incomplete one may
   * have missed this turn's writes and claims no delete, so the Files page
   * says Files may be behind.
   */
  complete: boolean;
  /** The end listing stopped at its caps (not an unreadable or vanished entry). */
  capped: boolean;
  /** Generated folders the capped end listing met (`findIgnoreHints`); empty unless `capped`. */
  ignoreHints: string[];
  /** Folders the listing was not permitted to open: a permissions problem, not a cap. */
  unreadablePaths: string[];
}

/** A Drive turn's projection into Files and its mirror note. */
export interface DriveTurnSettlement {
  sync: WorkspaceSyncResult;
  /** The mirror note (`filesMirrorNotice`): entries Studio added to ignore, an unusable ignore setting, unreadable or over-cap files. */
  mirrorNotice: string | null;
  /** The site auto-publish failure copy, if any. */
  turnNotice: string | null;
}

function emptyDriveSync(projectId: string): WorkspaceSyncResult {
  return {
    projectId,
    synced: 0,
    syncedPaths: [],
    confirmedPaths: [],
    deletedPaths: [],
    deletedFolderPaths: [],
    createdFolderPaths: [],
    skipped: {},
  };
}

type MirrorNoticeFacts = Parameters<typeof filesMirrorNotice>[0];
const NO_MIRROR_NOTICE_FACTS: MirrorNoticeFacts = {
  ignoreWarnings: [],
  ignoreUsable: true,
  tooLargePaths: [],
  stalePaths: [],
  unreadablePaths: [],
};

/** A capped listing that met folders Studio may add: the settlement starts the background catch-up after its edit. */
function settlementCatchesUp(listing: Pick<DriveShellChanges, "capped" | "ignoreHints"> | undefined): boolean {
  return listing?.capped === true && folderIgnoreHints(listing.ignoreHints).length > 0;
}

/**
 * Settles a Drive turn into Files: the one-way mirror refresh of the paths the
 * turn touched, then the generated-site auto-publish from the paths that refresh
 * wrote. No project lock and no host copy: concurrent settlements of the same
 * project run at once, and each Files row lands by compare-and-set on its
 * version (one re-read and retry, then the next refresh), while
 * `files_refresh_pending` keeps the pre-destroy refresh owed.
 *
 * CHECKPOINT DECISION: a Drive turn writes no checkpoint. Every mirrored file
 * keeps its Files version history, and the project's git covers the rest. This
 * is the single place to add one back if the owner overrides it.
 *
 * Returns null when the Drive is not bootstrapped (Files keeps its rows).
 */
export async function settleDriveTurnFromMirror(
  runtime: Pick<ProjectDriveRuntime, "refreshPaths" | "refreshProject" | "publishTurnSites">,
  lease: ProjectDriveLease,
  input: {
    touchedFiles: readonly TurnTouchedFile[];
    /** Recovery of a turn whose manifest was never recorded: refresh the whole project. */
    wholeProject?: boolean;
    publisher: MirrorPublisher;
    /** A failed or stopped turn never auto-publishes. */
    autoPublish: boolean;
    timingMarks?: TurnTimingMarks;
    /** The turn's shell-edit listing: its unreadable paths join the note. */
    listing?: Pick<DriveShellChanges, "unreadablePaths">;
    /** Paths this turn end already wrote into Files ahead of the listing; they count as this settlement's writes. */
    earlyWrittenPaths?: readonly string[];
    /**
     * What a capped listing added to the project's ignore (`addDriveIgnoreEntries`):
     * the edited file and a concurrent write kept beside it join the touched paths.
     */
    ignoreEdit?: DriveIgnoreEdit;
  },
): Promise<DriveTurnSettlement | null> {
  const added = input.ignoreEdit?.added ?? null;
  const keptPath = input.ignoreEdit?.keptPath;
  // The file Studio edited and a write it kept are refreshed like the turn's own: a still-capped project may not reach them.
  const edited = [...(added ? [added.file] : []), ...(keptPath ? [keptPath] : [])];
  const paths = [...new Set([...input.touchedFiles.map((file) => file.path), ...edited])];
  const empty = emptyDriveSync(lease.projectId);
  const notice = (facts: MirrorNoticeFacts) =>
    filesMirrorNotice(
      {
        ...facts,
        unreadablePaths: [...new Set([...facts.unreadablePaths, ...(input.listing?.unreadablePaths ?? [])])],
      },
      added,
    );
  if (!input.wholeProject && paths.length === 0) {
    return { sync: empty, mirrorNotice: notice(NO_MIRROR_NOTICE_FACTS), turnNotice: null };
  }
  const refreshed = input.wholeProject
    ? await runtime.refreshProject(lease, input.publisher)
    : await runtime.refreshPaths(lease, paths, input.publisher);
  if (refreshed.status !== "refreshed") return null;
  const trashed = new Set(refreshed.trashedPaths);
  const writtenPaths = [
    ...new Set([...(input.earlyWrittenPaths ?? []).filter((path) => !trashed.has(path)), ...refreshed.writtenPaths]),
  ].sort();
  const mirrored: WorkspaceSyncResult = {
    ...empty,
    synced: writtenPaths.length,
    syncedPaths: writtenPaths,
    confirmedPaths: writtenPaths,
    deletedPaths: refreshed.trashedPaths,
  };
  const sync = input.autoPublish
    ? await runtime.publishTurnSites(mirrored, { ...input.publisher, timingMarks: input.timingMarks })
    : mirrored;
  return {
    sync,
    mirrorNotice: notice(refreshed),
    turnNotice: buildSiteAutoPublishFailureNotice(
      sync.autoPublishFailures,
      countPublishedSiteUpdates(sync.autoPublishResults),
    ),
  };
}

/**
 * The live turn end of a Drive turn. A failed refresh never fails the turn:
 * the files are safe on the Drive, so it is logged, Files is marked behind
 * until the next whole-project refresh, and the turn settles with nothing projected.
 */
export async function settleProjectDriveTurn(
  runtime: Pick<
    ProjectDriveRuntime,
    "refreshPaths" | "refreshProject" | "publishTurnSites" | "markFilesMirrorIncomplete" | "refreshProjectInBackground"
  >,
  turn: ProjectDriveTurn,
  input: {
    touchedFiles: readonly TurnTouchedFile[];
    autoPublish: boolean;
    log: Logger;
    timingMarks?: TurnTimingMarks;
    /** The turn's shell-edit listing: a capped one adds the generated folders it met to the project's ignore. */
    listing?: Pick<DriveShellChanges, "capped" | "ignoreHints" | "unreadablePaths" | "othersChanged">;
    earlyWrittenPaths?: readonly string[];
  },
): Promise<DriveTurnSettlement> {
  // Before any refresh, which may fail: a config Studio changed is always told in the chat.
  const ignoreEdit = input.listing?.capped
    ? await addDriveIgnoreEntries(turn.lease, input.listing.ignoreHints)
    : undefined;
  // The capped listing may have missed this turn's writes, and other chats' changes wait for it
  // (`prepareDriveTurnSettlement` left them here): the single-flight background refresh catches
  // the project up under the new rules, started only after this turn's own paths settled, so it
  // never claims this turn's writes or feeds its publish.
  const catchUp = () => {
    if (ignoreEdit?.added || (settlementCatchesUp(input.listing) && (input.listing?.othersChanged ?? 0) > 0)) {
      runtime.refreshProjectInBackground(turn.lease.projectId, turn.publisher);
    }
  };
  const nothing = {
    sync: emptyDriveSync(turn.lease.projectId),
    mirrorNotice: filesMirrorNotice(NO_MIRROR_NOTICE_FACTS, ignoreEdit?.added ?? null),
    turnNotice: null,
  };
  try {
    const settled = await settleDriveTurnFromMirror(runtime, turn.lease, {
      ...input,
      publisher: turn.publisher,
      ...(ignoreEdit ? { ignoreEdit } : {}),
    });
    catchUp();
    if (settled) return settled;
    input.log.warn("turn-end mirror refresh skipped: the project Drive is not bootstrapped", {
      project_id: turn.lease.projectId,
    });
    return nothing;
  } catch (error) {
    input.log.error("turn-end mirror refresh failed; Files catches up at the next refresh", {
      project_id: turn.lease.projectId,
      task_id: turn.publisher.taskId,
      error: error instanceof Error ? error.message : String(error),
    });
    // The Files page says Files is behind until a whole-project refresh catches it up.
    await runtime.markFilesMirrorIncomplete(turn.lease.projectId);
    catchUp();
    return nothing;
  }
}

/**
 * The reply-referenced paths the Drive holds as regular files under exactly
 * that name. A reply's path is model-authored text: a mis-cased name (Files
 * scopes rows ignoring case, the Drive scan does not), a folder, or a missing
 * file would make the scoped mirror refresh trash a live row or walk a whole
 * subtree, so only an exact, present file joins the touched set. Each path is
 * probed on its own, so a folder never spends another path's scan budget.
 */
export async function presentDriveFiles(lease: ProjectDriveLease, paths: readonly string[]): Promise<string[]> {
  // A path the Drive refuses (`.studio/`, a NUL) would fail every later scoped scan of the touched set.
  const drivePaths = [...new Set(paths)].filter(isExactDrivePath);
  const present = new Set<string>();
  await runInLanes(drivePaths, MIRROR_CONCURRENCY, async (path) => {
    const scan = await lease.scan({ paths: [path], ignore: [], maxEntries: 1, maxDirectories: 1, hashMaxBytes: -1 });
    if (scan.entries.some((entry) => entry.kind === "file" && entry.path === path)) present.add(path);
  });
  return paths.filter((path) => present.has(path));
}

/**
 * The worker's turn end on a Drive turn, prepared once after the overwrite
 * check: the touched set (the tools' paths plus the shell edits, recorded in
 * the receipt so a recovery mirrors the same paths) and the two settlement
 * callbacks. A failed shell-edit listing keeps the tools' paths; the next
 * refresh catches the rest.
 */
export async function prepareDriveTurnSettlement(
  runtime: Pick<
    ProjectDriveRuntime,
    "refreshPaths" | "refreshProject" | "publishTurnSites" | "markFilesMirrorIncomplete" | "refreshProjectInBackground"
  >,
  turn: ProjectDriveTurn,
  input: {
    cwdPath: string;
    toolTouchedFiles: readonly TurnTouchedFile[];
    /**
     * Project files the turn's replies show or link (`replyReferencedWorkspacePaths`).
     * A file only a shell command wrote is found by the whole-project listing
     * alone, which stops at its caps in a large project; mirroring these paths
     * too keeps every image and file link in the reply loadable.
     */
    replyReferencedPaths?: readonly string[];
    /** Images the imagegen MCP saved this turn: the chat shows them from Files, named or not. */
    generatedImagePaths?: readonly string[];
    log: Logger;
    timingMarks?: TurnTimingMarks;
    /**
     * Videos the imagegen MCP produced this turn. A Drive turn never reaches
     * `onSuccessfulTurn`, so their file cards are registered here, on the
     * ordering chat, proven by what the settlement mirrored into Files.
     */
    generatedVideos?: {
      sessionId: string;
      chatContextRoot: string | null | undefined;
      videos: readonly GeneratedVideoArtifact[];
    };
  },
) {
  // The images and styles of the pages this turn wrote or links load with the page, not after
  // a whole-project listing that a large project's caps can stop before it reaches them.
  const pageAssetsOf = (pages: readonly string[]) =>
    drivePageAssetPaths(turn.lease, pages).catch((error) => {
      // Only the early copy of the pages' assets is lost: the whole-project refresh still finds them.
      input.log.warn("page asset read on the project Drive failed", {
        project_id: turn.lease.projectId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { assets: [], readPages: [] };
    });
  // The pages the reply shows come first: they are what the person opens next.
  const knownPages = [
    ...(input.replyReferencedPaths ?? []),
    ...mergeTurnTouchedFiles(input.cwdPath, input.toolTouchedFiles)
      .filter((file) => !file.deleted)
      .map((file) => file.path),
  ];
  const [pages, presentReferenced] = await Promise.all([
    pageAssetsOf(knownPages),
    presentDriveFiles(turn.lease, [...(input.replyReferencedPaths ?? []), ...(input.generatedImagePaths ?? [])]).catch(
      (error) => {
        // Only the reply's links are lost: the next whole-project refresh still copies them.
        input.log.warn("reply-referenced file check on the project Drive failed", {
          project_id: turn.lease.projectId,
          error: error instanceof Error ? error.message : String(error),
        });
        return [];
      },
    ),
  ]);
  const pageAssets = pages.assets;
  // Both lists hold only exact files present on the Drive.
  const referenced = [...new Set([...presentReferenced, ...pageAssets])];
  // The chat is already showing these files: mirrored before the whole-Drive
  // listing, which takes minutes in a large project, so they load in seconds.
  const toolDeleted = new Set(input.toolTouchedFiles.filter((file) => file.deleted).map((file) => file.path));
  const early = referenced.filter((path) => !toolDeleted.has(path));
  const earlyWrittenPaths =
    early.length === 0
      ? []
      : await runtime
          .refreshPaths(turn.lease, early, turn.publisher)
          .then((refreshed) => (refreshed.status === "refreshed" ? refreshed.writtenPaths : []))
          .catch((error) => {
            // The settlement below refreshes them again with the rest of the turn.
            input.log.warn("early mirror of the reply's files failed", {
              project_id: turn.lease.projectId,
              error: error instanceof Error ? error.message : String(error),
            });
            return [];
          });
  let listingFailed = false;
  const shellChanges = await findDriveShellChanges(turn).catch((error): DriveShellChanges => {
    listingFailed = true;
    input.log.warn("shell-edit listing on the project Drive failed", {
      project_id: turn.lease.projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    // This turn's shell edits and deletes are unknown, not absent: Files is
    // marked behind and the background refresh below copies them over.
    return { files: [], othersChanged: 0, complete: false, capped: false, ignoreHints: [], unreadablePaths: [] };
  });
  // The Files-page banner shows now, not after the next whole-project refresh;
  // that refresh clears it once a complete scan catches Files up. Marked before
  // the refresh starts, so a fast refresh's clear is never overwritten by it.
  if (!shellChanges.complete) await runtime.markFilesMirrorIncomplete(turn.lease.projectId);
  // Other writers' changes (or this chat's edit of a file another chat owns),
  // and edits a failed listing could not name, reach Files from the
  // single-flight background refresh; this turn never waits.
  // A capped listing starts none here: a whole-project refresh would hit the same caps, unless the settlement adds ignore entries (it starts one then).
  // A capped listing with folders to add leaves it to the settlement, after its ignore edit
  // (`settlementCatchesUp`): started now, it would scan under the old rules and stop at the same cap.
  if ((shellChanges.othersChanged > 0 || listingFailed) && !settlementCatchesUp(shellChanges)) {
    runtime.refreshProjectInBackground(turn.lease.projectId, turn.publisher);
  }
  // A page a shell command wrote is known only now: it goes first in a second pass, then any
  // known page the first pass's limit left unread; their assets join the settlement's mirror.
  const readPages = new Set(pages.readPages);
  const { assets: shellPageAssets } = await pageAssetsOf(
    [...shellChanges.files.filter((file) => !file.deleted).map((file) => file.path), ...knownPages].filter(
      (path) => !readPages.has(path),
    ),
  );
  // Referenced paths go first, so a tool's or shell's own delete of one still wins.
  const touchedFiles = mergeTurnTouchedFiles(
    input.cwdPath,
    [...referenced, ...shellPageAssets].map((path) => ({ path, deleted: false })),
    input.toolTouchedFiles,
    shellChanges.files,
  );
  let settled: DriveTurnSettlement | null = null;
  const settle = async (autoPublish: boolean) => {
    settled = await settleProjectDriveTurn(runtime, turn, {
      touchedFiles,
      autoPublish,
      log: input.log,
      timingMarks: input.timingMarks,
      // A listing that never ran was not capped: no `ignore` advice for it in the chat.
      listing: listingFailed ? undefined : shellChanges,
      earlyWrittenPaths,
    });
    return settled;
  };
  return {
    touchedFiles,
    settleFailed: async () => (await settle(false)).sync,
    settleSuccessful: async () => {
      const result = await settle(true);
      if (input.generatedVideos) {
        // This host folder is empty or a frozen copy on a Drive project, so the
        // paths this settlement mirrored into Files prove the video landed.
        await registerGeneratedVideoDownloads({
          ...input.generatedVideos,
          workspaceCwd: input.cwdPath,
          mirroredPaths: new Set([...result.sync.syncedPaths, ...result.sync.confirmedPaths]),
        });
      }
      return { workspaceSync: result.sync, ...(result.turnNotice ? { turnNotice: result.turnNotice } : {}) };
    },
    /** The incomplete-mirror copy of the settlement that ran, if any. */
    mirrorNotice: (): string | null => (settled as DriveTurnSettlement | null)?.mirrorNotice ?? null,
  };
}

/**
 * Settlement recovery of a turn that ran on the project Drive. The host copy
 * may be stale here (a crash, another worker), so Files takes the turn's
 * touched paths from the Drive, the same settlement a live turn ends with,
 * on a lease of its own; nothing is versioned from the host copy.
 */
export async function settleProjectDriveTurnFromMirror(
  runtime: Pick<ProjectDriveRuntime, "openMirrorLease" | "refreshPaths" | "refreshProject" | "publishTurnSites">,
  input: {
    projectId: string;
    touchedFiles: readonly TurnTouchedFile[];
    /** The turn's manifest was never recorded (a crash before its receipt): refresh the whole project. */
    wholeProject: boolean;
    publisher: MirrorPublisher;
    /** False for a failed or stopped turn. */
    autoPublish: boolean;
  },
): Promise<WorkspaceSyncResult> {
  if (!input.wholeProject && input.touchedFiles.length === 0) return emptyDriveSync(input.projectId);
  const lease = await runtime.openMirrorLease(input.projectId);
  try {
    const settled = await settleDriveTurnFromMirror(runtime, lease, {
      touchedFiles: input.touchedFiles,
      wholeProject: input.wholeProject,
      publisher: input.publisher,
      autoPublish: input.autoPublish,
    });
    if (!settled) throw new Error("the project Drive is not bootstrapped; Files keeps its rows");
    return settled.sync;
  } finally {
    await lease.release();
  }
}
