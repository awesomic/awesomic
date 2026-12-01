import {
  MAX_BRIDGE_DIRECTORIES,
  MAX_BRIDGE_FILE_BYTES,
  MAX_WORKSPACE_PULL_CONVERGENCE_ROUNDS,
} from "../sandbox/bridge-limits.ts";
import {
  MAX_BRIDGE_SCANNED_ENTRIES,
  MAX_WORKSPACE_PULL_MANIFEST_BYTES,
  MAX_WORKSPACE_PULL_MANIFEST_ENTRIES,
  type WorkspacePullTruncation,
} from "../sandbox/file-bridge.ts";
import type {
  WorkspacePullArchiveManifestFailureReason,
  WorkspacePullManifestFailureReason,
} from "../sandbox/workspace-pull-delta.ts";
import type { WorkspacePullArchiveParseResult } from "../sandbox/workspace-pull-pagination.ts";

function formatCount(value: number): string {
  return value.toLocaleString("en-US");
}

type WorkspacePullStop = "scan" | "limit" | "path" | "readback";

/**
 * Every pull skip-histogram reason that means the pull stopped before it could
 * bring the files back. The parser failure reasons come from their result
 * types, so a new one fails this file's typecheck until it gets a story here.
 */
type WorkspacePullStopReason =
  | "enumerate_failed"
  | "convergence_failed"
  | "archive_metadata_invalid"
  | "manifest_unreadable"
  | "archive_unreadable"
  | WorkspacePullManifestFailureReason
  | Extract<WorkspacePullArchiveParseResult, { ok: false }>["reason"]
  | WorkspacePullArchiveManifestFailureReason;

/**
 * Each stop reason mapped to the plain story it tells. The structural record
 * keeps every per-file counter at zero for these stops, so without this map the
 * user was sent to hunt for unreadable files that do not exist.
 *
 * Producers: `workspace-pull-pagination.ts` bumps `enumerate_failed` when the
 * sandbox scan command times out (`PULL_ENUMERATION_TIMEOUT_MS`) or exits
 * non-zero, and the archive/manifest reasons when its output cannot be read
 * back or verified; `workspace-pull-convergence.ts` bumps `convergence_failed`
 * at the whole-pull deadline, byte envelope, or round cap.
 *
 * Ordered: the first present reason wins. A reason not named here keeps the
 * generic structural copy.
 */
const WORKSPACE_PULL_STOP_BY_REASON = {
  enumerate_failed: "scan",
  convergence_failed: "limit",
  manifest_path_disallowed: "path",
  archive_metadata_invalid: "readback",
  manifest_unreadable: "readback",
  manifest_malformed: "readback",
  archive_unreadable: "readback",
  archive_invalid: "readback",
  archive_size_mismatch: "readback",
  archive_digest_mismatch: "readback",
} as const satisfies Record<WorkspacePullStopReason, WorkspacePullStop>;

const PULL_STOP_COPY: Record<WorkspacePullStop, { cause: string; advice: string }> = {
  scan: {
    cause: "The scan of the agent's workspace for changed files ran out of time or hit an error.",
    advice:
      "Ask the agent to continue and it will try again. If this keeps happening, the project may have more files than one scan can cover; ask the agent which folders are largest.",
  },
  limit: {
    cause: "This turn reached the time or size limit for bringing files back in one turn.",
    advice: "Reduce or split the generated output, then ask the agent to continue.",
  },
  path: {
    cause:
      "A file or folder name in the agent's workspace cannot be saved, for example because it contains a backslash or is nested too deeply.",
    advice: "Ask the agent to rename or move it, then continue.",
  },
  readback: {
    cause: "The list of changed files from the agent's workspace could not be verified, so copying them stopped.",
    advice: "Ask the agent to continue and it will try again.",
  },
};

function workspacePullStop(skipped: Readonly<Record<string, number>>): WorkspacePullStop | null {
  for (const [reason, stop] of Object.entries(WORKSPACE_PULL_STOP_BY_REASON)) {
    if ((skipped[reason] ?? 0) > 0) return stop;
  }
  return null;
}

export function buildWorkspacePullTruncationNotice(
  truncation: WorkspacePullTruncation | undefined,
  /** The same pull's skip histogram; it names why a counter-free structural pull stopped. */
  skipped: Readonly<Record<string, number>>,
): string | null {
  if (!truncation) return null;
  const deletionStatus = truncation.deletionAuthorized
    ? "Files deleted in this turn were still removed safely."
    : "Deletions were withheld because this turn's full file list was not available.";

  if (truncation.kind === "transient") {
    const rounds = truncation.roundsAttempted ?? 1;
    const convergence =
      rounds >= MAX_WORKSPACE_PULL_CONVERGENCE_ROUNDS
        ? ` Saving was attempted ${MAX_WORKSPACE_PULL_CONVERGENCE_ROUNDS} times and some files are still missing; the next turn can finish only after the output is reduced or split.`
        : "";
    if ((truncation.transferFailed ?? 0) > 0) {
      const failures = truncation.transferFailed ?? 0;
      return `Not all of this turn's files were saved to your project because ${formatCount(failures)} file transfer${failures === 1 ? "" : "s"} failed.${convergence} Check the affected workspace files, then ask the agent to continue; another turn alone may not finish saving them. ${deletionStatus}`;
    }
    return `Not all of this turn's files were saved to your project because the per-turn transfer limit was reached.${convergence} Reduce or split the generated output, then ask the agent to continue; another turn alone may not save the remaining files. ${deletionStatus}`;
  }

  const actions: string[] = [];
  if (truncation.oversized > 0) {
    actions.push(
      `shrink or split ${formatCount(truncation.oversized)} file${truncation.oversized === 1 ? "" : "s"} larger than ${MAX_BRIDGE_FILE_BYTES / (1024 * 1024)} MB`,
    );
  }
  if (truncation.manifestEntryCap > 0) {
    actions.push(`reduce the project to ${formatCount(MAX_WORKSPACE_PULL_MANIFEST_ENTRIES)} files or fewer`);
  }
  if (truncation.manifestBytesCap > 0) {
    actions.push(
      `shorten file paths or reduce the number of files so the file list stays under ${MAX_WORKSPACE_PULL_MANIFEST_BYTES / (1024 * 1024)} MB`,
    );
  }
  if (truncation.directoryCap > 0) {
    actions.push(`reduce the project to ${formatCount(MAX_BRIDGE_DIRECTORIES)} folders or fewer`);
  }
  if ((truncation.scanEntryCap ?? 0) > 0) {
    actions.push(`reduce the project to ${formatCount(MAX_BRIDGE_SCANNED_ENTRIES)} files and folders or fewer`);
  }
  if ((truncation.readFailed ?? 0) > 0) {
    const failures = truncation.readFailed ?? 0;
    actions.push(`repair or remove ${formatCount(failures)} unreadable workspace file${failures === 1 ? "" : "s"}`);
  }
  const stop = workspacePullStop(skipped);
  if (stop) {
    const { cause, advice } = PULL_STOP_COPY[stop];
    const next = actions.length > 0 ? `Please ${actions.join("; ")}, then ask the agent to continue.` : advice;
    return `Some of this turn's files may not be in your project yet. ${cause} ${next} ${deletionStatus}`;
  }
  const action = actions.length > 0 ? actions.join("; ") : "inspect the project for unreadable or unsupported paths";
  return `Not all of this turn's files were saved to your project because of a problem with some files or folders. Please ${action}, then ask the agent to continue. ${deletionStatus}`;
}

export function combineWorkspaceTurnNotices(...notices: ReadonlyArray<string | null | undefined>): string | null {
  const present = notices.filter((notice): notice is string => Boolean(notice));
  return present.length > 0 ? present.join("\n\n") : null;
}

/** Bounded so one pathological turn cannot turn a notice into a file listing. */
const MAX_LISTED_CONFLICT_PATHS = 5;

/**
 * Tell the user which files this turn did not overwrite, and why.
 *
 * A refused write means a sibling chat in the same project changed the file
 * after this turn pushed. That chat's version is the one on disk, so the
 * silent alternative — replacing it with content derived from the version it
 * superseded — would destroy work nobody asked to discard.
 */
export function buildWorkspaceStaleBaseConflictNotice(paths: readonly string[] | undefined): string | null {
  if (!paths || paths.length === 0) return null;

  const listed = paths.slice(0, MAX_LISTED_CONFLICT_PATHS);
  const remainder = paths.length - listed.length;
  const names = listed.map(markdownCodeSpan).join(", ");
  const andMore = remainder > 0 ? `, and ${formatCount(remainder)} more` : "";
  const subject = paths.length === 1 ? "one file" : `${formatCount(paths.length)} files`;

  return `Studio kept another chat's change to ${subject} instead of overwriting ${paths.length === 1 ? "it" : "them"}: ${names}${andMore}. Another chat in this project changed or removed ${paths.length === 1 ? "it" : "them"} while this turn was running, so this turn's copy was based on an older version and was not applied. Review the current project and ask the agent to redo the change on top of what is there now.`;
}

/**
 * After an interruption, recovery saved this turn's changes to existing files
 * without the record of what the turn started from, so it could not check
 * whether another chat changed them meanwhile. Say so plainly.
 */
export function buildWorkspaceRecoveredUnverifiedNotice(paths: readonly string[] | undefined): string | null {
  if (!paths || paths.length === 0) return null;
  const listed = paths.slice(0, MAX_LISTED_CONFLICT_PATHS);
  const remainder = paths.length - listed.length;
  const names = listed.map(markdownCodeSpan).join(", ");
  const andMore = remainder > 0 ? `, and ${formatCount(remainder)} more` : "";
  return paths.length === 1
    ? `Studio saved this turn's change to ${names} after an interruption. It could not check whether another chat changed the file meanwhile; if one did, that version is in the file's history in Files.`
    : `Studio saved this turn's changes to ${names}${andMore} after an interruption. It could not check whether another chat changed these files meanwhile; if one did, that version is in each file's history in Files.`;
}

/**
 * After an interruption, recovery kept the project's copy of files whose Files
 * history could not show that replacing them was safe: no usable history, or
 * a project copy Files could not restore. Say what was not saved.
 */
export function buildWorkspaceRecoveredKeptNotice(paths: readonly string[] | undefined): string | null {
  if (!paths || paths.length === 0) return null;
  const listed = paths.slice(0, MAX_LISTED_CONFLICT_PATHS);
  const remainder = paths.length - listed.length;
  const names = listed.map(markdownCodeSpan).join(", ");
  const andMore = remainder > 0 ? `, and ${formatCount(remainder)} more` : "";
  return paths.length === 1
    ? `After an interruption, Studio kept the project's copy of ${names} and did not save this turn's version: its history in Files could not show that this turn changed it last, or could not restore the project's copy if it were replaced. If this turn changed it, ask the agent to redo the change.`
    : `After an interruption, Studio kept the project's copies of ${names}${andMore} and did not save this turn's versions: their history in Files could not show that this turn changed them last, or could not restore the project's copies if they were replaced. If this turn changed them, ask the agent to redo the changes.`;
}

/**
 * One file name as a Markdown code span. A name may itself contain backticks,
 * so the fence is one backtick longer than the longest run inside it
 * (CommonMark), padded when the name starts or ends with one.
 */
function markdownCodeSpan(text: string): string {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/**
 * Tell the overwritten chat which of its saves another writer replaced
 * afterwards (the later save wins). It promises no Files history: this chat's
 * bytes may have been replaced on the Drive before any mirror saw them.
 */
export function buildWorkspaceSavedOverByOthersNotice(paths: readonly string[]): string | null {
  if (paths.length === 0) return null;
  const names = paths.slice(0, MAX_LISTED_CONFLICT_PATHS).map(markdownCodeSpan).join(", ");
  const remainder = paths.length - MAX_LISTED_CONFLICT_PATHS;
  const andMore = remainder > 0 ? `, and ${formatCount(remainder)} more` : "";
  return paths.length === 1
    ? `Another chat or a Files edit saved over ${names} after this chat changed it, so this chat's change is no longer in the file.`
    : `Another chat or a Files edit saved over ${names}${andMore} after this chat changed them, so this chat's changes are no longer in those files.`;
}

/**
 * Tell the overwritten chat which files it changed that another chat or a
 * Files delete removed afterwards (the later change wins). The Files trash
 * holds the last copy Files saved, which may predate this chat's change.
 */
export function buildWorkspaceDeletedByOthersNotice(paths: readonly string[]): string | null {
  if (paths.length === 0) return null;
  const names = paths.slice(0, MAX_LISTED_CONFLICT_PATHS).map(markdownCodeSpan).join(", ");
  const remainder = paths.length - MAX_LISTED_CONFLICT_PATHS;
  const andMore = remainder > 0 ? `, and ${formatCount(remainder)} more` : "";
  return paths.length === 1
    ? `${names} was deleted by another chat or a Files edit after this chat changed it. Its last saved copy is in Trash in Files for 30 days.`
    : `${names}${andMore} were deleted by another chat or a Files edit after this chat changed them. Their last saved copies are in Trash in Files for 30 days.`;
}

/**
 * Tell the user which files this chat saved over (the later save wins).
 *
 * Only the overwriting chat says this. `overwrittenUnsavedPaths` replaced
 * another chat's Drive write that never reached Files, so no history holds it.
 * A delete is restorable for 30 days. Saving over a Files version stays silent:
 * that version is already in the file's Files history.
 */
export function buildWorkspaceOverwriteNotice(input: {
  overwrittenUnsavedPaths?: readonly string[];
  overwrittenDeletedPaths?: readonly string[];
}): string | null {
  const unsaved = input.overwrittenUnsavedPaths ?? [];
  const deleted = input.overwrittenDeletedPaths ?? [];
  const parts: string[] = [];
  if (unsaved.length > 0) {
    const names = unsaved.slice(0, MAX_LISTED_CONFLICT_PATHS).map(markdownCodeSpan).join(", ");
    const remainder = unsaved.length - MAX_LISTED_CONFLICT_PATHS;
    const andMore = remainder > 0 ? `, and ${formatCount(remainder)} more` : "";
    parts.push(
      unsaved.length === 1
        ? `This chat saved over ${names} while another chat was changing it, so the other chat's version was replaced.`
        : `This chat saved over ${names}${andMore} while another chat was changing them, so the other chat's versions were replaced.`,
    );
  }
  if (deleted.length > 0) {
    const lines = deleted
      .slice(0, MAX_LISTED_CONFLICT_PATHS)
      .map(
        (path) =>
          `Deleted ${markdownCodeSpan(path)}, which was changed elsewhere while this chat was working. Restore it from Trash in Files.`,
      );
    const remainder = deleted.length - MAX_LISTED_CONFLICT_PATHS;
    if (remainder > 0) lines.push(`…and ${formatCount(remainder)} more deleted file${remainder === 1 ? "" : "s"}.`);
    parts.push(lines.join("\n"));
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
}
