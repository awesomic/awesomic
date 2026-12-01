/**
 * Durable move + workspace mirror + compensation, as one unit.
 *
 * A committed row move with a failed workspace mirror is the incident state
 * this train exists to prevent: the old path stays on disk and the next
 * path-keyed scan reverts the move. So a mirror conflict reverts the durable
 * move and surfaces the conflict instead of reporting success. A missing
 * workspace source is benign — upload-origin files never materialize on disk,
 * and there is nothing left behind for sync to resurrect.
 */

import type { PgPool } from "@/db/pool.ts";
import {
  type MoveProjectFilesResult,
  type MoveProjectFolderResult,
  moveProjectFilesForAgent,
  moveProjectFolderForAgent,
  type RenameProjectItemResult,
  renameProjectItemForAgent,
} from "./agent-project-file-organize.ts";
import type { ProjectFileSyncScope } from "./agent-project-file-sync.ts";
import { MOVE_FILES_NAME_TAKEN_REASON } from "./agent-project-file-sync-contract.ts";
import { openFilesWrite } from "./drive-write-through.ts";
import { ProjectItemNameTakenError } from "./project-item-name-taken.ts";
import {
  isBenignMirrorOutcome,
  mirrorMovesInWorkspace,
  type WorkspaceMoveMirrorItem,
  type WorkspaceMoveMirrorOutcome,
} from "./workspace-move-mirror.ts";

/**
 * On the project VM the Drive is the tree the move must reach, so it is renamed
 * there (a failed rename is a non-benign outcome and the durable move is
 * reverted below); elsewhere the host workspace mirror runs as before.
 */
async function mirrorMoves(
  projectId: string | null,
  cwdPath: string | null,
  items: readonly WorkspaceMoveMirrorItem[],
): Promise<WorkspaceMoveMirrorOutcome[] | null> {
  if (items.length === 0) return null;
  let opened: Awaited<ReturnType<typeof openFilesWrite>>;
  try {
    opened = await openFilesWrite(projectId);
  } catch {
    // The durable move already committed; a VM that cannot be reached reverts it.
    return items.map((item) => ({ ...item, status: "skipped", reason: "drive_unavailable" }));
  }
  await using filesWrite = opened;
  const drive = filesWrite.drive;
  if (!drive) return cwdPath ? mirrorMovesInWorkspace(cwdPath, items) : null;
  const outcomes: WorkspaceMoveMirrorOutcome[] = [];
  for (const item of items) {
    const renamed = await drive.renameReporting(item.fromPath, item.toPath).catch(() => "failed" as const);
    outcomes.push(
      renamed === "renamed"
        ? { ...item, status: "moved" }
        : { ...item, status: "skipped", reason: renamed === "absent" ? "missing_source" : "drive_rename_failed" },
    );
  }
  return outcomes;
}

export interface MoveProjectFilesWithMirrorResult extends MoveProjectFilesResult {
  workspaceMirror?: WorkspaceMoveMirrorOutcome[];
}

export async function moveProjectFilesWithWorkspaceMirror(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  input: { fileIds: string[]; destinationFolderId?: string | null },
  cwdPath: string | null,
): Promise<MoveProjectFilesWithMirrorResult> {
  const result = await moveProjectFilesForAgent(pool, scope, input);
  const outcomes = await mirrorMoves(scope.projectId, cwdPath, result.movedPaths);
  if (!outcomes) return result;
  const conflicted = new Map<string, WorkspaceMoveMirrorOutcome>();
  for (const outcome of outcomes) {
    const fileId = (outcome as { fileId?: unknown }).fileId;
    if (!isBenignMirrorOutcome(outcome) && typeof fileId === "string") conflicted.set(fileId, outcome);
  }
  if (conflicted.size === 0) return { ...result, workspaceMirror: outcomes };

  const revertGroups = new Map<string | null, string[]>();
  for (const moved of result.movedPaths) {
    if (!conflicted.has(moved.fileId)) continue;
    const group = revertGroups.get(moved.fromParentFolderId) ?? [];
    group.push(moved.fileId);
    revertGroups.set(moved.fromParentFolderId, group);
  }
  // A name taken back home meanwhile leaves that move committed but unmirrored:
  // move every group back first, then say which files stayed, never "reverted".
  const notReverted: string[] = [];
  for (const [parentFolderId, fileIds] of revertGroups) {
    const revert = await moveProjectFilesForAgent(pool, scope, { fileIds, destinationFolderId: parentFolderId });
    for (const entry of revert.skipped) {
      if (entry.reason !== MOVE_FILES_NAME_TAKEN_REASON) continue;
      const outcome = conflicted.get(entry.fileId);
      notReverted.push(
        `${outcome ? `${outcome.fromPath} -> ${outcome.toPath}` : entry.fileId} could not be mirrored in the workspace (${outcome?.reason ?? "mirror_failed"}) and could not be moved back. ${entry.message ?? ""}`.trim(),
      );
    }
  }
  if (notReverted.length > 0) throw new Error(`move not reverted: ${notReverted.join(" ")}`);
  return {
    moved: result.moved.filter((fileId) => !conflicted.has(fileId)),
    movedPaths: result.movedPaths.filter((moved) => !conflicted.has(moved.fileId)),
    skipped: [
      ...result.skipped,
      ...[...conflicted.entries()].map(([fileId, outcome]) => ({
        fileId,
        reason: `workspace_conflict_reverted:${outcome.reason ?? "mirror_failed"}`,
      })),
    ],
    workspaceMirror: outcomes,
  };
}

export interface MoveProjectFolderWithMirrorResult extends MoveProjectFolderResult {
  workspaceMirror?: WorkspaceMoveMirrorOutcome[];
}

export class ProjectFolderMoveWorkspaceConflictError extends Error {
  constructor(public readonly outcome: WorkspaceMoveMirrorOutcome) {
    super(
      `folder move reverted: workspace path ${outcome.fromPath} could not be mirrored (${outcome.reason ?? "mirror_failed"})`,
    );
    this.name = "ProjectFolderMoveWorkspaceConflictError";
  }
}

export async function moveProjectFolderWithWorkspaceMirror(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  input: { folderId: string; destinationFolderId?: string | null },
  cwdPath: string | null,
): Promise<MoveProjectFolderWithMirrorResult> {
  const result = await moveProjectFolderForAgent(pool, scope, input);
  const outcomes = await mirrorMoves(scope.projectId, cwdPath, result.movedPaths);
  if (!outcomes) return result;
  const conflict = outcomes.find((outcome) => !isBenignMirrorOutcome(outcome));
  if (!conflict) return { ...result, workspaceMirror: outcomes };
  await moveProjectFolderForAgent(pool, scope, {
    folderId: input.folderId,
    destinationFolderId: result.previousParentFolderId,
  });
  throw new ProjectFolderMoveWorkspaceConflictError(conflict);
}

export interface RenameProjectItemWithMirrorResult extends RenameProjectItemResult {
  workspaceMirror?: WorkspaceMoveMirrorOutcome[];
}

export class ProjectItemRenameWorkspaceConflictError extends Error {
  constructor(public readonly outcome: WorkspaceMoveMirrorOutcome) {
    super(
      `rename reverted: workspace path ${outcome.fromPath} could not be mirrored (${outcome.reason ?? "mirror_failed"})`,
    );
    this.name = "ProjectItemRenameWorkspaceConflictError";
  }
}

export async function renameProjectItemWithWorkspaceMirror(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  input: { kind: "file" | "folder"; id: string; name: string },
  cwdPath: string | null,
): Promise<RenameProjectItemWithMirrorResult> {
  const result = await renameProjectItemForAgent(pool, scope, input);
  const outcomes = await mirrorMoves(scope.projectId, cwdPath, result.movedPaths);
  if (!outcomes) return result;
  const conflict = outcomes.find((outcome) => !isBenignMirrorOutcome(outcome));
  if (!conflict) return { ...result, workspaceMirror: outcomes };
  try {
    await renameProjectItemForAgent(pool, scope, { kind: input.kind, id: input.id, name: result.previousName });
  } catch (error) {
    // The old name was taken meanwhile: the rename stands unmirrored, which the agent must hear as such.
    if (!(error instanceof ProjectItemNameTakenError)) throw error;
    throw new Error(
      `rename not reverted: ${conflict.fromPath} -> ${conflict.toPath} could not be mirrored in the workspace (${conflict.reason ?? "mirror_failed"}) and could not be renamed back. ${error.message}`,
    );
  }
  throw new ProjectItemRenameWorkspaceConflictError(conflict);
}
