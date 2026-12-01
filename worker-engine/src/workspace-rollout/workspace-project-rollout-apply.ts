import { createHash } from "node:crypto";
import { closeSync, openSync, statfsSync, writeSync } from "node:fs";
import { basename, dirname } from "node:path";
import {
  clearDirectoryContents,
  DIRECTORY_OPEN_FLAGS,
  ensureDirectoryPathAt,
  openDirectoryPathAt,
  openExistingDirectoryPathAt,
  openFileForExclusiveWriteAt,
  readFileAtBoundedResult,
  removeEmptyDirectoryEntryIfPresent,
  renameDirectoryEntryExclusive,
  setFileExecutableModeAt,
  unlinkFileAt,
  writeFileExclusiveAt,
} from "@/agent/directory-fd.ts";
import { resolveProjectWorkspacePath, resolveTaskWorkspacePath } from "@/agent/workspace.ts";
import type { PgPool } from "@/db/pool.ts";
import { isProjectFilesWriteOnDrive } from "@/project-files/drive-write-through.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import { isStorageObjectNotFoundError } from "./storage-object-not-found.ts";
import {
  DEFAULT_WORKSPACE_ROLLOUT_LIMITS,
  loadWorkspaceProjectFilesProjection,
  sha256,
  type WorkspaceProjectFileProjectionEntry,
} from "./workspace-project-files-projection.ts";
import { loadWorkspaceProjectRolloutAuthority } from "./workspace-project-rollout-dry-run-authority.ts";
import {
  loadProjectWorkspaceRolloutManifest,
  manifestRowToPlanEntry,
  reconstructManifestFingerprint,
} from "./workspace-project-rollout-manifest.ts";
import {
  planWorkspaceProjectRollout,
  type WorkspaceRolloutPlan,
  type WorkspaceRolloutPlanEntry,
} from "./workspace-project-rollout-plan.ts";
import {
  DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
  resolveWorkspaceProjectRolloutProfile,
  type WorkspaceProjectRolloutProfile,
} from "./workspace-project-rollout-profile.ts";
import {
  DEFAULT_WORKSPACE_ROLLOUT_SNAPSHOT_LIMITS,
  isWorkspaceRolloutSnapshotExcludedEntry,
  snapshotWorkspaceRolloutDirectory,
  type WorkspaceRolloutDirectorySnapshot,
  type WorkspaceRolloutSnapshotLimits,
} from "./workspace-project-rollout-snapshot.ts";

const WORKSPACE_ROLLOUT_OPERATION_MAX_TASKS = 1_000;

import {
  beginProjectWorkspaceRolloutApply,
  completeProjectWorkspaceRolloutApply,
  completeProjectWorkspaceRolloutRollback,
  hasProjectWorkspaceRolloutApplyAuthority,
  loadProjectWorkspaceRolloutPlanRow,
  loadProjectWorkspaceRolloutReceipts,
  loadProjectWorkspaceRolloutState,
  markProjectWorkspaceRolloutReceipt,
  type ProjectWorkspaceRolloutActor,
  ProjectWorkspaceRolloutConflictError,
  type ProjectWorkspaceRolloutReceiptRow,
  type ProjectWorkspaceRolloutRow,
  type ProjectWorkspaceRolloutSource,
  recordProjectWorkspaceRolloutDryRun,
} from "./workspace-project-rollout-state.ts";

export interface WorkspaceProjectRolloutApplyInput {
  pool: PgPool;
  projectId: string;
  operationId: string;
  artifactsRoot?: string;
  storage?: StorageDriver;
  actor?: ProjectWorkspaceRolloutActor;
  /** Test-only crash injection after N durable publishes. Never wired to HTTP. */
  interruptAfterPublishedEntriesForTest?: number;
  /** Test-only crash injection after FS publish but before receipt transition. */
  interruptAfterFilesystemPublishesForTest?: number;
  /** Test-only crash injection after N rollback mutations. Never wired to HTTP. */
  interruptRollbackAfterMutationForTest?: number;
  /** Injectable non-mutating probe; production uses statfs on the canonical root. */
  filesystemFreeBytesProbe?: (path: string) => number | Promise<number>;
}

export async function dryRunWorkspaceProjectRollout(
  input: WorkspaceProjectRolloutApplyInput,
): Promise<WorkspaceRolloutPlan> {
  const state = await loadProjectWorkspaceRolloutState(input.pool, input.projectId);
  if (!state || state.operation_id !== input.operationId || state.state !== "quiesced") {
    throw new ProjectWorkspaceRolloutConflictError(
      "Project workspace rollout must be quiesced before dry-run",
      "PROJECT_WORKSPACE_ROLLOUT_NOT_QUIESCED",
    );
  }
  const profile = resolveWorkspaceProjectRolloutProfile(state.cohort_key);
  const context = await reconstructPlan(input, input.storage ?? getStorageDriver(), [], undefined, profile);
  await recordProjectWorkspaceRolloutDryRun(input.pool, {
    projectId: input.projectId,
    operationId: input.operationId,
    plan: context.plan,
    actor: input.actor,
  });
  return context.plan;
}

/** Applies or resumes one exact server-derived plan. No caller filesystem paths are accepted. */
export async function applyWorkspaceProjectRollout(input: WorkspaceProjectRolloutApplyInput) {
  const storage = input.storage ?? getStorageDriver();
  const state = await loadProjectWorkspaceRolloutState(input.pool, input.projectId);
  if (
    !state ||
    state.operation_id !== input.operationId ||
    !["quiesced", "applying", "applied"].includes(state.state)
  ) {
    throw new ProjectWorkspaceRolloutConflictError(
      "Project workspace rollout operation is not ready to apply",
      "PROJECT_WORKSPACE_ROLLOUT_OPERATION_MISMATCH",
    );
  }
  if (state.state === "applied") return state;
  const profile = resolveWorkspaceProjectRolloutProfile(state.cohort_key);

  const durableReceipts =
    state.state === "applying"
      ? await loadProjectWorkspaceRolloutReceipts(input.pool, input.projectId, input.operationId)
      : [];
  const context = await reconstructPlan(input, storage, durableReceipts, state.target_existed ?? undefined, profile);
  if (context.plan.status !== "ready") throw applyError("PLAN_BLOCKED");
  if (state.state === "applying") assertDurablePlan(state.plan_fingerprint, context.plan, durableReceipts);
  else {
    await beginProjectWorkspaceRolloutApply(input.pool, {
      projectId: input.projectId,
      operationId: input.operationId,
      plan: context.plan,
      actor: input.actor,
    });
  }

  const roots = openRolloutRoots(input.projectId, input.operationId, input.artifactsRoot);
  const { targetFd, stagingFd } = roots;
  let publishedThisRun = 0;
  let filesystemPublishesThisRun = 0;
  try {
    const diskBudget = await createFilesystemDiskBudget(
      input,
      profile,
      resolveProjectWorkspacePath(input.projectId, input.artifactsRoot),
    );
    // Packet-private staging is disposable. Canonical entries are never cleared.
    clearDirectoryContents(stagingFd);
    const receiptByOrdinal = new Map(
      (await loadProjectWorkspaceRolloutReceipts(input.pool, input.projectId, input.operationId)).map((row) => [
        row.ordinal,
        row,
      ]),
    );
    if ([...receiptByOrdinal.values()].some((receipt) => receipt.status === "rolling_back")) {
      throw applyError("ROLLBACK_IN_PROGRESS");
    }
    for (const entry of context.plan.entries) {
      const receipt = receiptByOrdinal.get(entry.ordinal);
      if (!receipt) throw applyError("RECEIPT_MISSING");
      const present =
        context.presentOwnedOrdinals.has(entry.ordinal) || exactSnapshotExcludedReceiptEntryPresent(targetFd, entry);
      if (receipt.status === "published") {
        if (!present) throw applyError("TARGET_DRIFT");
        continue;
      }
      if (present) {
        await publishReceipt(input, entry.ordinal);
        publishedThisRun++;
        maybeInterruptApply(input, publishedThisRun);
        continue;
      }
      if (entry.entryKind === "directory") {
        ensureDirectoryPathAt(targetFd, entry.destinationRelativePath);
      } else {
        diskBudget?.assertCanPublish(entry.sizeBytes);
        await writeFileEntryToStaging(storage, stagingFd, entry, context.projectFileById, input.artifactsRoot);
        setFileExecutableModeAt(stagingFd, entry.destinationRelativePath, entry.mode);
        publishStagedFile(stagingFd, targetFd, entry.destinationRelativePath);
      }
      filesystemPublishesThisRun++;
      await diskBudget?.recordPublish(entry.entryKind === "file" ? entry.sizeBytes : 0);
      if (input.interruptAfterFilesystemPublishesForTest === filesystemPublishesThisRun) {
        throw applyError("TEST_INTERRUPT");
      }
      await publishReceipt(input, entry.ordinal);
      publishedThisRun++;
      maybeInterruptApply(input, publishedThisRun);
    }
    await diskBudget?.finish();
  } finally {
    cleanupAndCloseRolloutRoots(roots);
  }

  // Full reconstruction proves sources did not mutate mid-copy and every
  // operation-owned target entry still exactly matches its durable receipt.
  const finalReceipts = await loadProjectWorkspaceRolloutReceipts(input.pool, input.projectId, input.operationId);
  const verified = await reconstructPlan(input, storage, finalReceipts, context.plan.targetExisted, profile);
  assertDurablePlan(context.plan.planFingerprint, verified.plan, finalReceipts);
  return completeProjectWorkspaceRolloutApply(input.pool, {
    projectId: input.projectId,
    operationId: input.operationId,
    artifactsRoot: input.artifactsRoot,
    actor: input.actor,
  });
}

/** Exact, idempotent rollback. Enabled workspaces retain canonical copies. */
export async function rollbackWorkspaceProjectRollout(input: WorkspaceProjectRolloutApplyInput) {
  const state = await loadProjectWorkspaceRolloutState(input.pool, input.projectId);
  if (!state || state.operation_id !== input.operationId) throw applyError("OPERATION_MISMATCH");
  if (state.state === "rolled_back") return state;
  // A project on its project VM keeps its tree on the Drive; rollback would
  // rebuild per-task trees from the stale host folder and lose the Drive's work.
  if (await isProjectFilesWriteOnDrive(input.projectId)) {
    throw new ProjectWorkspaceRolloutConflictError(
      "Project workspace rollback is unavailable: this project's files live on its project Drive",
      "PROJECT_WORKSPACE_ROLLOUT_ON_DRIVE",
    );
  }
  if (state.state === "enabled") {
    const terminal = await completeProjectWorkspaceRolloutRollback(input.pool, {
      projectId: input.projectId,
      operationId: input.operationId,
      retainedCopyStatus: "retained_enabled_rollback",
      actor: input.actor,
    });
    cleanupStagingRoot(input.projectId, input.operationId, input.artifactsRoot);
    return terminal;
  }
  const hasApplyAuthority = await hasProjectWorkspaceRolloutApplyAuthority(
    input.pool,
    input.projectId,
    input.operationId,
  );
  if (state.state === "failed" && !hasApplyAuthority) {
    return completeProjectWorkspaceRolloutRollback(input.pool, {
      projectId: input.projectId,
      operationId: input.operationId,
      retainedCopyStatus: "removed",
      actor: input.actor,
    });
  }
  if (!["applying", "applied", "failed"].includes(state.state)) {
    return completeProjectWorkspaceRolloutRollback(input.pool, {
      projectId: input.projectId,
      operationId: input.operationId,
      retainedCopyStatus: "removed",
      actor: input.actor,
    });
  }
  if (!hasApplyAuthority) throw applyError("PLAN_MISSING");

  const storage = input.storage ?? getStorageDriver();
  const profile = resolveWorkspaceProjectRolloutProfile(state.cohort_key);
  const receipts = await loadProjectWorkspaceRolloutReceipts(input.pool, input.projectId, input.operationId);
  const { plan, rollbackSource } = await resolveRollbackReconstruction(input, storage, receipts, state, profile);
  if (!plan.targetExists) {
    if (plan.targetExisted || receipts.some((receipt) => receipt.status === "published")) {
      throw applyError("TARGET_DRIFT");
    }
    for (const receipt of receipts) {
      if (receipt.status === "rolled_back") continue;
      if (receipt.status === "planned") {
        await rollbackReceipt(input, receipt.ordinal, "planned", "rolled_back");
      } else if (receipt.status === "rolling_back") {
        await rollbackReceipt(input, receipt.ordinal, "rolling_back", "rolled_back");
      }
    }
    return completeProjectWorkspaceRolloutRollback(input.pool, {
      projectId: input.projectId,
      operationId: input.operationId,
      retainedCopyStatus: "removed",
      rollbackSource,
      actor: input.actor,
    });
  }
  const targetPath = resolveProjectWorkspacePath(input.projectId, input.artifactsRoot);
  const targetFd = openSync(targetPath, DIRECTORY_OPEN_FLAGS);
  let rollbackMutations = 0;
  try {
    const descending = [...plan.entries].sort((left, right) => right.ordinal - left.ordinal);
    for (const entry of descending.filter((candidate) => candidate.entryKind === "file")) {
      const receipt = receipts[entry.ordinal];
      if (!receipt || receipt.status === "rolled_back") continue;
      const present =
        plan.presentOwnedOrdinals.has(entry.ordinal) || exactSnapshotExcludedReceiptEntryPresent(targetFd, entry);
      if (receipt.status === "planned" && !present) {
        await rollbackReceipt(input, entry.ordinal, "planned", "rolled_back");
        continue;
      }
      if (receipt.status === "published" && !present) throw applyError("TARGET_DRIFT");
      if (receipt.status === "planned" || receipt.status === "published") {
        await rollbackReceipt(input, entry.ordinal, receipt.status, "rolling_back");
      }
      if (present) {
        const read = readFileAtBoundedResult(targetFd, entry.destinationRelativePath, entry.sizeBytes);
        if (
          read.kind !== "data" ||
          read.data.byteLength !== entry.sizeBytes ||
          sha256(read.data) !== entry.sha256 ||
          read.mode !== entry.mode
        ) {
          throw applyError("TARGET_DRIFT");
        }
        unlinkFileAt(targetFd, entry.destinationRelativePath);
      }
      rollbackMutations++;
      maybeInterruptRollback(input, rollbackMutations);
      await rollbackReceipt(input, entry.ordinal, "rolling_back", "rolled_back");
    }
    for (const entry of descending.filter((candidate) => candidate.entryKind === "directory")) {
      const receipt = receipts[entry.ordinal];
      if (!receipt || receipt.status === "rolled_back") continue;
      const present =
        plan.presentOwnedOrdinals.has(entry.ordinal) || exactSnapshotExcludedReceiptEntryPresent(targetFd, entry);
      if (receipt.status === "planned" && !present) {
        await rollbackReceipt(input, entry.ordinal, "planned", "rolled_back");
        continue;
      }
      if (receipt.status === "published" && !present) throw applyError("TARGET_DRIFT");
      if (receipt.status === "planned" || receipt.status === "published") {
        await rollbackReceipt(input, entry.ordinal, receipt.status, "rolling_back");
      }
      if (present) removeOwnedEmptyDirectory(targetFd, entry.destinationRelativePath);
      rollbackMutations++;
      maybeInterruptRollback(input, rollbackMutations);
      await rollbackReceipt(input, entry.ordinal, "rolling_back", "rolled_back");
    }
  } finally {
    closeSync(targetFd);
  }
  const restored = snapshotWorkspaceRolloutDirectory(
    targetPath,
    snapshotLimitsForProfile(profile),
    DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
  );
  if (restored.fingerprint !== plan.targetFingerprint) throw applyError("TARGET_DRIFT");
  if (!plan.targetExisted) removeCanonicalRoot(targetPath);
  const terminal = await completeProjectWorkspaceRolloutRollback(input.pool, {
    projectId: input.projectId,
    operationId: input.operationId,
    retainedCopyStatus: "removed",
    rollbackSource,
    actor: input.actor,
  });
  cleanupStagingRoot(input.projectId, input.operationId, input.artifactsRoot);
  return terminal;
}

/** What the rest of `rollbackWorkspaceProjectRollout` needs, regardless of which reconstruction produced it. */
interface RollbackPlanReconstruction {
  entries: WorkspaceRolloutPlanEntry[];
  targetExisted: boolean;
  targetFingerprint: string;
  presentOwnedOrdinals: Set<number>;
  targetExists: boolean;
}

/**
 * Rollback's primary path re-derives the plan from live sources exactly like
 * resume does (`reconstructPlan`) and fails the same way resume does when the
 * derived plan drifts from durable authority (`assertDurablePlan`) — a
 * project_files row whose storage object vanished AFTER a successful
 * reconstruct but BEFORE the copy runs is exactly this: the projection
 * silently skips the dead row next time, so the re-derived plan has one
 * fewer entry and its fingerprint no longer matches.
 *
 * Unlike resume, rollback never needs a fresh copy from a possibly-changed
 * source — it only needs to know what it already published, and migration
 * 197's durable manifest can always answer that. So when the live path
 * throws or drifts here, rollback falls back to the durable manifest instead
 * of wedging the operation with neither resume nor rollback able to proceed.
 * An operation created before 197 has no manifest row and gets no fallback:
 * it fails exactly as it did before this change.
 */
async function resolveRollbackReconstruction(
  input: WorkspaceProjectRolloutApplyInput,
  storage: StorageDriver,
  receipts: ProjectWorkspaceRolloutReceiptRow[],
  state: ProjectWorkspaceRolloutRow,
  profile: WorkspaceProjectRolloutProfile,
): Promise<{ plan: RollbackPlanReconstruction; rollbackSource: ProjectWorkspaceRolloutSource }> {
  try {
    const context = await reconstructPlan(input, storage, receipts, state.target_existed ?? undefined, profile);
    assertDurablePlan(state.plan_fingerprint, context.plan, receipts);
    return {
      rollbackSource: "live_plan",
      plan: {
        entries: context.plan.entries,
        targetExisted: context.plan.targetExisted,
        targetFingerprint: context.plan.targetFingerprint,
        presentOwnedOrdinals: context.presentOwnedOrdinals,
        targetExists: context.targetExists,
      },
    };
  } catch (liveReconstructionError) {
    const durable = await loadDurableRollbackManifest(input.pool, input.projectId, input.operationId, state);
    if (!durable) throw liveReconstructionError;
    // The target side never depended on the failing live source reconstruction
    // (storage/legacy-task scan) — only receipts, which are already durable
    // and unaffected by a vanished source object.
    const rawTarget = snapshotWorkspaceRolloutDirectory(
      resolveProjectWorkspacePath(input.projectId, input.artifactsRoot),
      snapshotLimitsForProfile(profile),
      DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
    );
    const { presentOwnedOrdinals } = subtractExactReceiptOwnedEntries(rawTarget, receipts, durable.targetExisted);
    return {
      rollbackSource: "durable_manifest",
      plan: {
        entries: durable.entries,
        targetExisted: durable.targetExisted,
        targetFingerprint: durable.targetFingerprint,
        presentOwnedOrdinals,
        targetExists: rawTarget.exists,
      },
    };
  }
}

/**
 * Loads migration 197's durable manifest and cross-checks it against the
 * plan header row before trusting it. Returns `null` — never a synthesized
 * partial fallback — for any operation that predates 197 (no manifest rows
 * at all) or whose manifest row count doesn't match the plan's committed
 * `entry_count`, so the caller's original live-reconstruction error surfaces
 * completely unchanged: rollback for those operations behaves exactly as it
 * did before this migration.
 */
async function loadDurableRollbackManifest(
  pool: PgPool,
  projectId: string,
  operationId: string,
  state: ProjectWorkspaceRolloutRow,
): Promise<{ entries: WorkspaceRolloutPlanEntry[]; targetExisted: boolean; targetFingerprint: string } | null> {
  const planRow = await loadProjectWorkspaceRolloutPlanRow(pool, projectId, operationId);
  if (!planRow) return null;
  const manifestRows = await loadProjectWorkspaceRolloutManifest(pool, projectId, operationId);
  if (manifestRows.length !== planRow.entry_count) return null;
  const entries = manifestRows.map(manifestRowToPlanEntry);
  if (
    reconstructManifestFingerprint(entries) !== planRow.manifest_fingerprint ||
    planRow.plan_fingerprint !== state.plan_fingerprint
  ) {
    throw applyError("DURABLE_MANIFEST_CORRUPT");
  }
  return { entries, targetExisted: planRow.target_existed, targetFingerprint: planRow.target_fingerprint };
}

async function reconstructPlan(
  input: WorkspaceProjectRolloutApplyInput,
  storage: StorageDriver,
  receipts: ProjectWorkspaceRolloutReceiptRow[],
  originalTargetExisted?: boolean,
  profile: WorkspaceProjectRolloutProfile = resolveWorkspaceProjectRolloutProfile(undefined),
): Promise<{
  plan: WorkspaceRolloutPlan;
  projectFileById: Map<string, WorkspaceProjectFileProjectionEntry>;
  presentOwnedOrdinals: Set<number>;
  targetExists: boolean;
}> {
  const authority = await loadWorkspaceProjectRolloutAuthority(input.pool, input.projectId);
  if (authority.tasks.length > WORKSPACE_ROLLOUT_OPERATION_MAX_TASKS) throw applyError("TASK_COUNT_EXCEEDED");
  const operationStartedAt = Date.now();
  const projectionLimits = profile.limits
    ? {
        ...DEFAULT_WORKSPACE_ROLLOUT_LIMITS,
        maxEntries: profile.limits.projectionMaxEntries,
        maxTotalBytes: profile.limits.projectionMaxTotalBytes,
        maxTraversalSteps: profile.limits.projectionMaxSteps,
        maxTraversalMs: profile.limits.projectionMaxMs,
      }
    : DEFAULT_WORKSPACE_ROLLOUT_LIMITS;
  const projection = await loadWorkspaceProjectFilesProjection(input.pool, storage, input.projectId, projectionLimits);
  const projectEntries = projection.entries;
  const projectFileById = new Map(
    projectEntries
      .filter((entry): entry is WorkspaceProjectFileProjectionEntry => entry.entryKind === "file")
      .map((entry) => [entry.sourceId, entry]),
  );
  const snapshotLimits = snapshotLimitsForProfile(profile);
  let aggregateEntries = projectEntries.length;
  let aggregateSteps = projectEntries.length;
  let aggregateBytes = projectEntries.reduce(
    (total, entry) => total + (entry.entryKind === "file" ? entry.sizeBytes : 0),
    0,
  );
  const legacySources = authority.tasks.map((task) => {
    const snapshot = snapshotWorkspaceRolloutDirectory(
      resolveTaskWorkspacePath(task.taskId, input.artifactsRoot),
      snapshotLimits,
      profile,
    );
    aggregateEntries += snapshot.entries.length;
    aggregateSteps += snapshot.scanSteps ?? snapshot.entries.length;
    aggregateBytes += snapshot.totalBytes;
    assertWorkspaceRolloutOperationScanBounds(
      operationStartedAt,
      aggregateEntries,
      aggregateBytes,
      aggregateSteps,
      profile,
    );
    return { taskId: task.taskId, snapshot };
  });
  const rawTarget = snapshotWorkspaceRolloutDirectory(
    resolveProjectWorkspacePath(input.projectId, input.artifactsRoot),
    snapshotLimits,
    DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
  );
  aggregateEntries += rawTarget.entries.length;
  aggregateSteps += rawTarget.scanSteps ?? rawTarget.entries.length;
  aggregateBytes += rawTarget.totalBytes;
  assertWorkspaceRolloutOperationScanBounds(
    operationStartedAt,
    aggregateEntries,
    aggregateBytes,
    aggregateSteps,
    profile,
  );
  const { snapshot: target, presentOwnedOrdinals } = subtractExactReceiptOwnedEntries(
    rawTarget,
    receipts,
    originalTargetExisted,
  );
  return {
    projectFileById,
    presentOwnedOrdinals,
    targetExists: rawTarget.exists,
    plan: planWorkspaceProjectRollout({
      authority,
      projectEntries,
      legacySources,
      target,
      skippedProjectEntries: projection.skipped,
      profile,
    }),
  };
}

function snapshotLimitsForProfile(profile: WorkspaceProjectRolloutProfile): WorkspaceRolloutSnapshotLimits {
  if (!profile.limits) return DEFAULT_WORKSPACE_ROLLOUT_SNAPSHOT_LIMITS;
  return {
    ...DEFAULT_WORKSPACE_ROLLOUT_SNAPSHOT_LIMITS,
    maxEntries: profile.limits.perRootMaxEntries,
    maxTotalBytes: profile.limits.perRootMaxTotalBytes,
    maxSteps: profile.limits.perRootMaxSteps,
    maxMs: profile.limits.perRootMaxMs,
  };
}

export function assertWorkspaceRolloutOperationScanBounds(
  startedAt: number,
  entries: number,
  bytes: number,
  steps: number,
  profile: WorkspaceProjectRolloutProfile = resolveWorkspaceProjectRolloutProfile(undefined),
): void {
  const limits = profile.limits;
  const maxEntries = limits?.operationMaxEntries ?? DEFAULT_WORKSPACE_ROLLOUT_SNAPSHOT_LIMITS.maxEntries;
  const maxTotalBytes = limits?.operationMaxTotalBytes ?? DEFAULT_WORKSPACE_ROLLOUT_SNAPSHOT_LIMITS.maxTotalBytes;
  const maxSteps = limits?.operationMaxSteps ?? DEFAULT_WORKSPACE_ROLLOUT_SNAPSHOT_LIMITS.maxSteps;
  const maxMs = limits?.operationMaxMs ?? DEFAULT_WORKSPACE_ROLLOUT_SNAPSHOT_LIMITS.maxMs;
  if (entries > maxEntries) throw applyError("ENTRY_COUNT_EXCEEDED");
  if (bytes > maxTotalBytes) throw applyError("TOTAL_BYTES_EXCEEDED");
  if (steps > maxSteps) throw applyError("STEPS_EXCEEDED");
  if (Date.now() - startedAt > maxMs) throw applyError("TIME_EXCEEDED");
}

function subtractExactReceiptOwnedEntries(
  target: WorkspaceRolloutDirectorySnapshot,
  receipts: ProjectWorkspaceRolloutReceiptRow[],
  originalTargetExisted?: boolean,
): { snapshot: WorkspaceRolloutDirectorySnapshot; presentOwnedOrdinals: Set<number> } {
  const byPathHash = new Map(receipts.map((receipt) => [receipt.destination_path_hash, receipt]));
  const presentOwnedOrdinals = new Set<number>();
  const retained = target.entries.filter((entry) => {
    const receipt = byPathHash.get(sha256(entry.relativePath));
    if (!receipt) return true;
    const size = Number(receipt.size_bytes);
    const matches =
      receipt.entry_kind === entry.entryKind &&
      receipt.mode_bits === entry.mode &&
      (entry.entryKind === "directory"
        ? receipt.byte_sha256 === sha256("directory") && size === 0
        : receipt.byte_sha256 === entry.sha256 && size === entry.sizeBytes);
    if (!matches) throw applyError("TARGET_DRIFT");
    presentOwnedOrdinals.add(receipt.ordinal);
    return false;
  });
  return {
    presentOwnedOrdinals,
    snapshot: {
      exists: originalTargetExisted ?? target.exists,
      entries: retained,
      totalBytes: retained.reduce((total, entry) => total + (entry.entryKind === "file" ? entry.sizeBytes : 0), 0),
      fingerprint: sha256(JSON.stringify(retained)),
    },
  };
}

function assertDurablePlan(
  expectedPlanFingerprint: string | null | undefined,
  plan: WorkspaceRolloutPlan,
  receipts: ProjectWorkspaceRolloutReceiptRow[],
): void {
  if (!expectedPlanFingerprint || expectedPlanFingerprint !== plan.planFingerprint) throw applyError("PLAN_DRIFT");
  if (receipts.length !== plan.entries.length) throw applyError("RECEIPT_DRIFT");
  for (const entry of plan.entries) {
    const receipt = receipts[entry.ordinal];
    if (
      !receipt ||
      receipt.ordinal !== entry.ordinal ||
      receipt.destination_path_hash !== sha256(entry.destinationRelativePath) ||
      receipt.source_kind !== entry.sourceKind ||
      receipt.source_id !== entry.sourceId ||
      receipt.source_path_hash !== sha256(entry.sourceRelativePath) ||
      receipt.entry_kind !== entry.entryKind ||
      receipt.byte_sha256 !== entry.sha256 ||
      Number(receipt.size_bytes) !== entry.sizeBytes ||
      receipt.mode_bits !== entry.mode
    ) {
      throw applyError("RECEIPT_DRIFT");
    }
  }
}

/**
 * Writes one file entry directly into staging. `project_file` sources are
 * re-streamed from storage and verified as the stream is consumed, so the
 * object's bytes are never fully buffered in the worker (the aggregate 64 MiB
 * projection ceiling this removes). The `legacy_task` branch still reads a
 * single bounded file into memory — descriptor-relative streaming for that
 * source is a confinement-sensitive change out of scope here; it stays
 * bounded at `WORKSPACE_ROLLOUT_MAX_FILE_BYTES` (256 MiB) per file.
 */
async function writeFileEntryToStaging(
  storage: StorageDriver,
  stagingFd: number,
  entry: WorkspaceRolloutPlan["entries"][number],
  projectFileById: ReadonlyMap<string, WorkspaceProjectFileProjectionEntry>,
  artifactsRoot?: string,
): Promise<void> {
  if (entry.sourceKind === "project_file") {
    const source = projectFileById.get(entry.sourceId);
    if (!source) throw applyError("SOURCE_DRIFT");
    if (source.sizeBytes !== entry.sizeBytes || source.sha256 !== entry.sha256) throw applyError("SOURCE_DRIFT");
    if (source.source.kind === "link") {
      const bytes = Buffer.from(source.source.externalUrl, "utf8");
      if (bytes.byteLength !== entry.sizeBytes || sha256(bytes) !== entry.sha256) throw applyError("SOURCE_DRIFT");
      writeFileExclusiveAt(stagingFd, entry.destinationRelativePath, bytes);
      return;
    }
    await streamStoredProjectFileIntoStaging(
      storage,
      stagingFd,
      entry.destinationRelativePath,
      source.source.storagePath,
      entry.sizeBytes,
      entry.sha256,
    );
    return;
  }
  const bytes = readLegacyTaskEntryBytes(entry, artifactsRoot);
  if (bytes.byteLength !== entry.sizeBytes || sha256(bytes) !== entry.sha256) throw applyError("SOURCE_DRIFT");
  writeFileExclusiveAt(stagingFd, entry.destinationRelativePath, bytes);
}

/**
 * Re-streams one storage object straight into an exclusively-created staging
 * leaf, hashing and counting bytes as they are written. A short read, a long
 * read, or a hash/size mismatch throws `SOURCE_DRIFT` before the caller ever
 * renames the leaf into the canonical target, so a drifted source publishes
 * nothing — the partial staging leaf is discarded with the rest of staging by
 * the operation's `clearDirectoryContents` cleanup.
 *
 * An object that vanished between `reconstructPlan` and this copy throws the
 * distinct `SOURCE_OBJECT_MISSING` instead, so the operator sees the real
 * cause rather than a vague drift. Both outcomes publish nothing and both
 * still abort: apply owes the durable manifest an exact copy of every planned
 * entry, so a missing source is never skipped here the way the projection
 * skips an already-dead row.
 */
export async function streamStoredProjectFileIntoStaging(
  storage: StorageDriver,
  stagingFd: number,
  relativePath: string,
  storagePath: string,
  expectedSizeBytes: number,
  expectedSha256: string,
): Promise<void> {
  // The staging leaf is created BEFORE the stream is acquired on purpose. A
  // failure here (EEXIST on a surviving leaf, ENOENT, EACCES) then never
  // reaches object storage at all, so there is no connection to strand.
  const fileFd = openFileForExclusiveWriteAt(stagingFd, relativePath);
  const hash = createHash("sha256");
  let total = 0;
  try {
    // Only the storage read is classified, never the local write below. A
    // verified not-found means the exact object the durable plan and receipts
    // say to copy is gone, which is a distinct operator fact from generic
    // source drift. It is reported, never skipped: apply must publish exactly
    // the planned manifest or fail, so skipping here would silently violate it.
    let stream: ReadableStream;
    try {
      stream = await storage.getStream(storagePath);
    } catch (error) {
      if (isStorageObjectNotFoundError(error)) throw applyError("SOURCE_OBJECT_MISSING");
      throw error;
    }
    const reader = stream.getReader();
    try {
      while (true) {
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch (error) {
          // LocalDisk cannot fail any earlier: getStream() resolves for a
          // missing path and only the first read() raises ENOENT.
          if (isStorageObjectNotFoundError(error)) throw applyError("SOURCE_OBJECT_MISSING");
          throw error;
        }
        const { done, value } = chunk;
        if (done) break;
        total += value.byteLength;
        if (total > expectedSizeBytes) throw applyError("SOURCE_DRIFT");
        hash.update(value);
        writeChunkSync(fileFd, value);
      }
    } catch (error) {
      // Release the reader on EVERY failure inside the read/write region —
      // an over-long source, a storage-side read error, and a failing write
      // (ENOSPC on a bulk sweep is the expected one) all land here. A leaked
      // reader per file would keep its storage connection open and could
      // exhaust the client pool across a large batch, turning one recoverable
      // disk-full into a cascade that reports itself as a storage error.
      // The original error is rethrown untouched, so ENOSPC still surfaces as
      // ENOSPC and only real drift surfaces as SOURCE_DRIFT.
      await reader.cancel().catch(() => undefined);
      throw error;
    }
  } finally {
    closeSync(fileFd);
  }
  if (total !== expectedSizeBytes || hash.digest("hex") !== expectedSha256) throw applyError("SOURCE_DRIFT");
}

// intentionally duplicated: chat-context-relocation.ts owns an identical
// writeSync retry loop for its own (legacy chat context) confinement path;
// consolidating would cross an unrelated provider-isolation boundary.
function writeChunkSync(fd: number, chunk: Uint8Array): void {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const written = writeSync(fd, chunk, offset, chunk.byteLength - offset);
    if (written === 0) throw applyError("SOURCE_DRIFT");
    offset += written;
  }
}

function readLegacyTaskEntryBytes(entry: WorkspaceRolloutPlan["entries"][number], artifactsRoot?: string): Buffer {
  const sourceRoot = resolveTaskWorkspacePath(entry.sourceId, artifactsRoot);
  const rootFd = openSync(sourceRoot, DIRECTORY_OPEN_FLAGS);
  try {
    const read = readFileAtBoundedResult(
      rootFd,
      entry.sourceRelativePath,
      DEFAULT_WORKSPACE_ROLLOUT_SNAPSHOT_LIMITS.maxFileBytes,
    );
    if (read.kind !== "data") throw applyError("SOURCE_DRIFT");
    if ((0o600 | (read.mode & 0o111)) !== entry.mode) throw applyError("SOURCE_DRIFT");
    return read.data;
  } finally {
    closeSync(rootFd);
  }
}

function publishStagedFile(stagingFd: number, targetFd: number, relativePath: string): void {
  const parent = dirname(relativePath);
  const stageParentFd = openDirectoryPathAt(stagingFd, parent === "." ? null : parent);
  const targetParentFd = openDirectoryPathAt(targetFd, parent === "." ? null : parent);
  try {
    renameDirectoryEntryExclusive(stageParentFd, basename(relativePath), targetParentFd, basename(relativePath));
  } finally {
    closeSync(targetParentFd);
    closeSync(stageParentFd);
  }
}

async function publishReceipt(input: WorkspaceProjectRolloutApplyInput, ordinal: number): Promise<void> {
  await markProjectWorkspaceRolloutReceipt(input.pool, {
    projectId: input.projectId,
    operationId: input.operationId,
    ordinal,
    fromStatus: "planned",
    toStatus: "published",
  });
}

async function rollbackReceipt(
  input: WorkspaceProjectRolloutApplyInput,
  ordinal: number,
  fromStatus: "planned" | "published" | "rolling_back",
  toStatus: "rolling_back" | "rolled_back",
): Promise<void> {
  await markProjectWorkspaceRolloutReceipt(input.pool, {
    projectId: input.projectId,
    operationId: input.operationId,
    ordinal,
    fromStatus,
    toStatus,
  });
}

function removeOwnedEmptyDirectory(targetFd: number, relativePath: string): void {
  const existingFd = openExistingDirectoryPathAt(targetFd, relativePath);
  if (existingFd === null) throw applyError("TARGET_DRIFT");
  closeSync(existingFd);
  const parent = dirname(relativePath);
  const parentFd = openDirectoryPathAt(targetFd, parent === "." ? null : parent);
  try {
    if (!removeEmptyDirectoryEntryIfPresent(parentFd, basename(relativePath))) throw applyError("TARGET_DRIFT");
  } finally {
    closeSync(parentFd);
  }
}

/**
 * Canonical snapshots intentionally omit host seed files and empty platform
 * buckets. Durable receipts still own those exact entries, so crash recovery
 * probes only that closed path set descriptor-relatively before declaring
 * target drift. Arbitrary, symlinked, oversized, or byte-different occupants
 * never pass this check.
 */
function exactSnapshotExcludedReceiptEntryPresent(targetFd: number, entry: WorkspaceRolloutPlanEntry): boolean {
  if (!isWorkspaceRolloutSnapshotExcludedEntry(entry.destinationRelativePath, entry.entryKind)) return false;
  if (entry.entryKind === "directory") {
    const directoryFd = openExistingDirectoryPathAt(targetFd, entry.destinationRelativePath);
    if (directoryFd === null) return false;
    closeSync(directoryFd);
    return entry.sizeBytes === 0 && entry.sha256 === sha256("directory") && entry.mode === 0o700;
  }
  const read = readFileAtBoundedResult(targetFd, entry.destinationRelativePath, entry.sizeBytes);
  return (
    read.kind === "data" &&
    read.data.byteLength === entry.sizeBytes &&
    sha256(read.data) === entry.sha256 &&
    read.mode === entry.mode
  );
}

function removeCanonicalRoot(targetPath: string): void {
  const parentFd = openSync(dirname(targetPath), DIRECTORY_OPEN_FLAGS);
  try {
    if (!removeEmptyDirectoryEntryIfPresent(parentFd, basename(targetPath))) throw applyError("TARGET_DRIFT");
  } finally {
    closeSync(parentFd);
  }
}

function cleanupStagingRoot(projectId: string, operationId: string, artifactsRoot?: string): void {
  let roots: RolloutRoots;
  try {
    roots = openRolloutRoots(projectId, operationId, artifactsRoot, false);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  cleanupAndCloseRolloutRoots(roots);
}

interface WorkspaceRolloutDiskBudget {
  assertCanPublish(bytes: number): void;
  recordPublish(bytes: number): Promise<void>;
  finish(): Promise<void>;
}

async function createFilesystemDiskBudget(
  input: WorkspaceProjectRolloutApplyInput,
  profile: WorkspaceProjectRolloutProfile,
  targetPath: string,
): Promise<WorkspaceRolloutDiskBudget | null> {
  const limits = profile.limits;
  if (!limits) return null;
  const probe = input.filesystemFreeBytesProbe ?? defaultFilesystemFreeBytesProbe;
  let observedFreeBytes = await probe(targetPath);
  let reservedBytes = 0;
  let publishedSinceProbe = 0;
  assertFilesystemFreeBytes(observedFreeBytes, limits.minFreeBytes);

  const refresh = async () => {
    observedFreeBytes = await probe(targetPath);
    reservedBytes = 0;
    publishedSinceProbe = 0;
    assertFilesystemFreeBytes(observedFreeBytes, limits.minFreeBytes);
  };
  return {
    assertCanPublish(bytes: number) {
      assertFilesystemFreeBytes(observedFreeBytes - reservedBytes - bytes, limits.minFreeBytes);
    },
    async recordPublish(bytes: number) {
      reservedBytes += bytes;
      publishedSinceProbe++;
      if (publishedSinceProbe >= limits.publishBatchEntries) await refresh();
    },
    async finish() {
      if (publishedSinceProbe > 0) await refresh();
    },
  };
}

function defaultFilesystemFreeBytesProbe(path: string): number {
  const stats = statfsSync(path);
  return Number(stats.bavail) * Number(stats.bsize);
}

export function assertFilesystemFreeBytes(freeBytes: number, minimumFreeBytes: number): void {
  if (!Number.isFinite(freeBytes) || freeBytes < minimumFreeBytes) throw applyError("DISK_FLOOR_BREACHED");
}

function maybeInterruptApply(input: WorkspaceProjectRolloutApplyInput, count: number): void {
  if (input.interruptAfterPublishedEntriesForTest === count) throw applyError("TEST_INTERRUPT");
}

function maybeInterruptRollback(input: WorkspaceProjectRolloutApplyInput, count: number): void {
  if (input.interruptRollbackAfterMutationForTest === count) throw applyError("TEST_INTERRUPT");
}

interface RolloutRoots {
  artifactsFd: number;
  projectsFd: number;
  targetFd: number;
  rolloutProjectFd: number;
  stagingFd: number;
  operationId: string;
}

function openRolloutRoots(projectId: string, operationId: string, artifactsRoot?: string, create = true): RolloutRoots {
  const canonical = resolveProjectWorkspacePath(projectId, artifactsRoot);
  const artifactsFd = openSync(dirname(dirname(canonical)), DIRECTORY_OPEN_FLAGS);
  const openPath = create ? openDirectoryPathAt : openExistingDirectoryPathAt;
  let projectsFd: number | null = null;
  let targetFd: number | null = null;
  let rolloutProjectFd: number | null = null;
  let stagingFd: number | null = null;
  try {
    projectsFd = openPath(artifactsFd, "projects");
    if (projectsFd === null) throw Object.assign(new Error("canonical projects root missing"), { code: "ENOENT" });
    targetFd = openPath(projectsFd, projectId);
    if (targetFd === null) throw Object.assign(new Error("canonical project root missing"), { code: "ENOENT" });
    rolloutProjectFd = openPath(artifactsFd, `.workspace-rollout/${projectId}`);
    if (rolloutProjectFd === null) throw Object.assign(new Error("rollout project root missing"), { code: "ENOENT" });
    stagingFd = openPath(rolloutProjectFd, operationId);
    if (stagingFd === null) throw Object.assign(new Error("rollout operation root missing"), { code: "ENOENT" });
    return { artifactsFd, projectsFd, targetFd, rolloutProjectFd, stagingFd, operationId };
  } catch (error) {
    if (stagingFd !== null) closeSync(stagingFd);
    if (rolloutProjectFd !== null) closeSync(rolloutProjectFd);
    if (targetFd !== null) closeSync(targetFd);
    if (projectsFd !== null) closeSync(projectsFd);
    closeSync(artifactsFd);
    throw error;
  }
}

function cleanupAndCloseRolloutRoots(roots: RolloutRoots): void {
  let cleanupError: unknown;
  try {
    clearDirectoryContents(roots.stagingFd);
  } catch (error) {
    cleanupError = error;
  } finally {
    closeSync(roots.stagingFd);
  }
  try {
    if (!cleanupError) removeEmptyDirectoryEntryIfPresent(roots.rolloutProjectFd, roots.operationId);
  } catch (error) {
    cleanupError = error;
  } finally {
    closeSync(roots.rolloutProjectFd);
    closeSync(roots.targetFd);
    closeSync(roots.projectsFd);
    closeSync(roots.artifactsFd);
  }
  if (cleanupError) throw cleanupError;
}

function applyError(code: string): ProjectWorkspaceRolloutConflictError {
  return new ProjectWorkspaceRolloutConflictError(
    "Project workspace rollout exact apply authority changed",
    `PROJECT_WORKSPACE_ROLLOUT_${code}`,
  );
}
