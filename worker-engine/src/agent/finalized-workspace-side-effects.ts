import { randomUUID } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import type { ProjectEventBus } from "@/events/project-event-bus.ts";
import { createLogger } from "@/shared/logger.ts";
import type { ArtifactFinalizationOutcome } from "./artifact-finalization.ts";
import { type Checkpoint, createCheckpoint } from "./checkpoints.ts";
import { TURN_TIMING_FIELD_NAMES, type TurnTimingMarks } from "./turn-timing.ts";
import type { TurnTouchedFile } from "./turn-touched-files.ts";
import { syncWorkspaceToProjectFilesAndPublishReady, type WorkspaceSyncResult } from "./workspace-sync.ts";

const log = createLogger("finalized-workspace-side-effects");

type FinalizedOutcome = ArtifactFinalizationOutcome;

export interface FinalizedWorkspaceSideEffectsInput {
  taskId: string;
  sessionId: string;
  cwdPath: string;
  touchedFiles: readonly TurnTouchedFile[];
  hasPreferredArtifact: boolean;
  finalizationOutcome: FinalizedOutcome;
  timingMarks: TurnTimingMarks;
  /**
   * Auto-publish generated artifact sites for this turn. Defaults to true; a
   * thin turn passes false so agent-touched files land as untrusted drafts
   * (project_file_ready) and are never auto-published.
   */
  autoPublishSites?: boolean;
  /** Aborts when the project save lock is lost; the sync stops before its next Files write. */
  saveFence?: AbortSignal;
}

export interface FinalizedWorkspaceSideEffectsDependencies {
  createCheckpoint?: typeof createCheckpoint;
  createCheckpointId?: () => string;
  syncWorkspace?: typeof syncWorkspaceToProjectFilesAndPublishReady;
}

export type FinalizedWorkspaceSideEffectsResult = {
  status: "persisted";
  checkpoint: Checkpoint | null;
  sync: WorkspaceSyncResult;
};

export async function persistFinalizedWorkspaceSideEffects(
  pool: PgPool,
  projectEvents: ProjectEventBus,
  input: FinalizedWorkspaceSideEffectsInput,
  dependencies: FinalizedWorkspaceSideEffectsDependencies = {},
): Promise<FinalizedWorkspaceSideEffectsResult> {
  const syncWorkspace = dependencies.syncWorkspace ?? syncWorkspaceToProjectFilesAndPublishReady;

  const checkpointId = input.hasPreferredArtifact ? (dependencies.createCheckpointId ?? randomUUID)() : null;
  const sync = await syncWorkspace(
    pool,
    {
      taskId: input.taskId,
      sessionId: input.sessionId,
      checkpointId,
      cwdPath: input.cwdPath,
      sourceKind: "agent_write",
      touchedFiles: input.touchedFiles,
      allowEmpty: true,
      autoPublishSites: input.autoPublishSites ?? true,
      timingMarks: input.timingMarks,
      saveFence: input.saveFence,
    },
    projectEvents,
  );

  input.saveFence?.throwIfAborted();
  const checkpointStartedAt = Date.now();
  const writeCheckpoint = dependencies.createCheckpoint ?? createCheckpoint;
  const checkpoint = checkpointId
    ? await writeCheckpoint(pool, {
        id: checkpointId,
        taskId: input.taskId,
        sessionId: input.sessionId,
        cwdPath: input.cwdPath,
        triggeredBy: "agent",
        note: "Agent turn",
      })
    : null;
  input.timingMarks.mark(TURN_TIMING_FIELD_NAMES.checkpointMs, Math.max(0, Date.now() - checkpointStartedAt));

  return { status: "persisted", checkpoint, sync };
}

export interface FailedTurnWorkspaceWritesInput {
  taskId: string;
  sessionId: string;
  cwdPath: string;
  touchedFiles: readonly TurnTouchedFile[];
  timingMarks: TurnTimingMarks;
  /** Aborts when the project save lock is lost; the sync stops before its next Files write. */
  saveFence?: AbortSignal;
}

export interface FailedTurnWorkspaceWritesDependencies {
  syncWorkspace?: typeof syncWorkspaceToProjectFilesAndPublishReady;
}

/** A save of nothing: a failed or stopped turn that wrote no file. */
function emptyFailedTurnWorkspaceSync(): WorkspaceSyncResult {
  return {
    projectId: null,
    synced: 0,
    syncedPaths: [],
    confirmedPaths: [],
    deletedPaths: [],
    deletedFolderPaths: [],
    createdFolderPaths: [],
    skipped: {},
  };
}

/**
 * Retains files written before a terminal provider error without treating the
 * incomplete turn as a finalized artifact. Deletions, checkpoints, and site
 * auto-publishing remain success-only side effects.
 *
 * The filter is the point of this function, not an implementation detail: the
 * provider died mid-turn, so the touched set is a half-finished record of a turn
 * that never decided anything, and destroying user data on that evidence is worse
 * than losing it. Only `onFailedTurnWorkspaceWrites` may call this. A post-turn
 * failure is a different situation and uses
 * {@link persistUnfinalizedTurnWorkspaceMutations}.
 */
export async function persistFailedTurnWorkspaceWrites(
  pool: PgPool,
  projectEvents: ProjectEventBus,
  input: FailedTurnWorkspaceWritesInput,
  dependencies: FailedTurnWorkspaceWritesDependencies = {},
): Promise<WorkspaceSyncResult | null> {
  const writtenFiles = input.touchedFiles.filter((file) => !file.deleted && file.kind !== "directory");
  // Nothing to write is a completed save, not a missing one. A turn the user
  // stopped before it wrote a file lands here; returning null made the
  // settlement read "project sync failed" and the reply showed "We couldn't
  // confirm this turn finished saving" after a reload.
  if (writtenFiles.length === 0) return emptyFailedTurnWorkspaceSync();

  const syncWorkspace = dependencies.syncWorkspace ?? syncWorkspaceToProjectFilesAndPublishReady;
  return syncWorkspace(
    pool,
    {
      taskId: input.taskId,
      sessionId: input.sessionId,
      cwdPath: input.cwdPath,
      sourceKind: "agent_write",
      touchedFiles: writtenFiles,
      allowEmpty: true,
      autoPublishSites: false,
      timingMarks: input.timingMarks,
      saveFence: input.saveFence,
    },
    projectEvents,
  );
}

export interface UnfinalizedTurnWorkspaceMutationsInput {
  taskId: string;
  sessionId: string;
  cwdPath: string;
  touchedFiles: readonly TurnTouchedFile[];
  timingMarks: TurnTimingMarks;
  /** Aborts when the project save lock is lost; the sync stops before its next Files write. */
  saveFence?: AbortSignal;
}

export interface UnfinalizedTurnWorkspaceMutationsDependencies {
  syncWorkspace?: typeof syncWorkspaceToProjectFilesAndPublishReady;
}

/**
 * Projects a *completed* agent turn whose post-turn finalization never reached the
 * projection: the whole touched set, deletions and directories included.
 *
 * This is deliberately wider than {@link persistFailedTurnWorkspaceWrites}, and the
 * difference is the evidence, not the caller's taste. There the provider died
 * mid-stream and the touched set records a turn that never finished deciding. Here
 * the turn ran to completion and its `rm`, `mv` and `mkdir` are as deliberate as its
 * writes; what failed afterwards was artifact validation, which inspects the
 * preferred artifact and says nothing about whether a deletion was intended. The
 * success path hands this exact touched set to this exact sync.
 *
 * Withholding the deletions is not the safe default it looks like. It leaves
 * `project_files` asserting that files the agent removed are still there, so Studio
 * Files and every later turn read a tree the workspace does not have — the shape of
 * a Production incident where a shell `rm` evaporated while the agent reported the
 * deletion as done.
 *
 * The sync's own protections are untouched and do the real safety work:
 * `softDeleteTouchedWorkspaceSyncFiles` only tombstones rows this workspace owns by
 * `source_kind`, and `restoreUnownedTouchedWorkspaceFiles` restores a user upload the
 * agent deleted instead of tombstoning it. Re-enabling the normal projection is the
 * whole change; none of those guards is bypassed.
 *
 * Still withheld, because they assert something finalization never got to check:
 *
 * - no checkpoint, because a restore point asserts the turn's state is coherent and
 *   a partial one restores to a state that never existed (it would also displace a
 *   good snapshot through the per-task prune);
 * - no site auto-publish, because finalization validates exactly what publish and
 *   preview serve, so a snapshot whose validation threw must not reach the live site.
 */
export async function persistUnfinalizedTurnWorkspaceMutations(
  pool: PgPool,
  projectEvents: ProjectEventBus,
  input: UnfinalizedTurnWorkspaceMutationsInput,
  dependencies: UnfinalizedTurnWorkspaceMutationsDependencies = {},
): Promise<WorkspaceSyncResult | null> {
  if (input.touchedFiles.length === 0) return null;

  const syncWorkspace = dependencies.syncWorkspace ?? syncWorkspaceToProjectFilesAndPublishReady;
  return syncWorkspace(
    pool,
    {
      taskId: input.taskId,
      sessionId: input.sessionId,
      cwdPath: input.cwdPath,
      sourceKind: "agent_write",
      touchedFiles: input.touchedFiles,
      allowEmpty: true,
      autoPublishSites: false,
      timingMarks: input.timingMarks,
      saveFence: input.saveFence,
    },
    projectEvents,
  );
}

export type UnprojectedTurnWorkspaceMutationCompensationDependencies = UnfinalizedTurnWorkspaceMutationsDependencies;

/**
 * Guards one invariant for the post-turn success path: it never ends — by throw
 * or by early return — with this turn's workspace mutations missing from `project_files`.
 *
 * Artifact finalization runs above the only projection call on that path, so a
 * throw there or another early return used to drop the whole
 * turn's writes, deletions and folder changes. Nothing re-projects them afterwards:
 * the next turn diffs the sandbox against the same already-stale host workspace,
 * sees no change, and omits those paths from its touched set, so a paid turn's work
 * survives only as bytes on disk that no product surface reads — and a deletion
 * survives as nothing at all, because the row it should have tombstoned stays live.
 *
 * `finalize` reports reaching the projection by calling the callback it is handed.
 * That call belongs immediately *before* the projection, never after: a throw from
 * inside the projection means it already ran in part, and a second sync would
 * rewrite `project_files.metadata` wholesale and strip the `checkpoint_id` the first
 * pass had just stamped.
 *
 * Compensation runs {@link persistUnfinalizedTurnWorkspaceMutations} — the same
 * touched set the success path projects, minus the checkpoint and the site
 * auto-publish — at most once per turn, whichever route reaches it. It does not
 * change how the turn settles: the original error propagates untouched into the
 * post-turn error channel, and a compensation failure is logged rather than thrown
 * so it can never mask that error.
 */
export async function runWithUnprojectedTurnWorkspaceMutationCompensation<T>(
  pool: PgPool,
  projectEvents: ProjectEventBus,
  input: UnfinalizedTurnWorkspaceMutationsInput,
  finalize: (markWorkspaceProjectionAttempted: () => void) => Promise<T>,
  dependencies: UnprojectedTurnWorkspaceMutationCompensationDependencies = {},
): Promise<T> {
  let workspaceProjectionAttempted = false;
  let compensationSettled = false;

  // One body for both routes — the `finally` below and the deferred runnable —
  // so "at most once per turn" is a property of this closure rather than an
  // agreement between two call sites that can drift apart.
  const compensateOnce = async (): Promise<void> => {
    if (workspaceProjectionAttempted || compensationSettled) return;
    compensationSettled = true;
    try {
      const sync = await persistUnfinalizedTurnWorkspaceMutations(pool, projectEvents, input, dependencies);
      if (sync) {
        log.info("unprojected agent turn workspace mutations compensated", {
          task_id: input.taskId,
          session_id: input.sessionId,
          files_synced: sync.synced,
          files_skipped: sync.skipped,
          files_deleted: sync.deletedPaths.length,
          folders_created: sync.createdFolderPaths.length,
          folders_deleted: sync.deletedFolderPaths.length,
          // The turn already carries its own error, so the deletion notice this
          // path would otherwise surface to the user has nowhere to ride; the
          // files themselves are restored on disk either way.
          unowned_deletions_restored: sync.restoredUnownedDeletionPaths?.length ?? 0,
          unowned_deletions_confirmation_required: sync.unownedDeletionPaths?.length ?? 0,
          never_projected_uploads_skipped: sync.skippedNeverProjectedUploadPaths?.length ?? 0,
        });
      }
    } catch (error) {
      log.error("unprojected agent turn workspace mutation compensation failed", {
        task_id: input.taskId,
        session_id: input.sessionId,
        error: String(error),
      });
    }
  };

  try {
    return await finalize(() => {
      workspaceProjectionAttempted = true;
    });
  } finally {
    await compensateOnce();
  }
}
