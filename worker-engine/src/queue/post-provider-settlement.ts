import type { TurnTouchedFile } from "@/agent/turn-touched-files.ts";
import {
  buildWorkspaceSettlementReceipt,
  failedTurnWithheldMutations,
  isLossOnlySettlementFailure,
  type WorkspaceSettlementPublication,
  type WorkspaceSettlementReceipt,
  type WorkspaceSettlementSkip,
} from "@/agent/workspace-settlement-receipt.ts";
import type { WorkspaceSyncResult } from "@/agent/workspace-sync.ts";
import type { PgPool } from "@/db/pool.ts";
import type { WorkspaceBridgeResult } from "@/sandbox/file-bridge.ts";
import type { Logger } from "@/shared/logger.ts";
import type { AgentSuccessfulTurnResult } from "./agent-turn-contract.ts";
import { finishTurnSettlement, saveTurnSettlementReceipt } from "./turn-settlement-store.ts";

/** Histogram entries that count protocol/cleanup operations, never project paths. */
const OPERATIONAL_SETTLEMENT_SKIP_REASONS = new Set([
  "archive_digest_mismatch",
  "archive_invalid",
  "archive_metadata_invalid",
  "archive_size_mismatch",
  "archive_unreadable",
  "cleanup_failed",
  "convergence_failed",
  "delete_empty_enumeration_confirmed",
  "delete_unsafe_empty_enumeration",
  "delete_unsafe_truncated",
  "delta_baseline_unavailable",
  "delta_baseline_untrusted",
  "delta_hash_unavailable",
  // Creating a promised sandbox directory and removing our own stale staged
  // copy are bridge housekeeping. Naming those paths in a user-facing "not
  // saved" list would send someone looking for a file they never wrote.
  "directory_create_failed",
  "removal_failed",
  "directory_count_cap",
  "entry_count_cap",
  "enumerate_failed",
  "file_count_cap",
  "manifest_invalid",
  "manifest_malformed",
  "manifest_path_disallowed",
  "manifest_unreadable",
  "persistent_restore_reconciliation_cap",
  "total_cap",
]);

/** A settlement step that produced no result: one failed operation, never a project path. */
export function failedSettlementStepSkip(reason: "pull_failed" | "project_sync_failed"): WorkspaceSettlementSkip {
  return { reason, count: 1, unit: "operations", paths: [] };
}

function skipsFromHistogram(
  histogram: Readonly<Record<string, number>>,
  known: readonly { path: string; reason: string }[],
): WorkspaceSettlementSkip[] {
  const pathsByReason = new Map<string, string[]>();
  for (const entry of known) {
    const paths = pathsByReason.get(entry.reason) ?? [];
    paths.push(entry.path);
    pathsByReason.set(entry.reason, paths);
  }
  return Object.entries(histogram).flatMap(([reason, count]) => {
    if (count <= 0) return [];
    const paths = [...new Set(pathsByReason.get(reason) ?? [])].sort();
    return OPERATIONAL_SETTLEMENT_SKIP_REASONS.has(reason)
      ? [{ reason, count, unit: "operations" as const, paths: [] }]
      : [{ reason, count: Math.max(count, paths.length), paths }];
  });
}

function pullSkips(result: WorkspaceBridgeResult): WorkspaceSettlementSkip[] {
  // Each collected path carries the reason its histogram entry was counted
  // under. Relabelling them all as one reason silently dropped every path
  // whose bridge bumped something else, which is what turned a nameable
  // partial save into `loss.certainty: "unknown"`.
  const known: { path: string; reason: string }[] = result.failedPaths
    .filter((entry) => entry.root === "project")
    .map((entry) => ({ path: entry.path, reason: entry.reason }));
  for (const entry of result.oversizedFiles ?? []) {
    if (entry.root === "project") known.push({ path: entry.path, reason: "oversized" });
  }
  return skipsFromHistogram(result.skipped, known);
}

function publications(result: WorkspaceSyncResult): WorkspaceSettlementPublication[] {
  return (result.autoPublishResults ?? []).map((publication) => ({
    path: publication.path,
    status: publication.status,
    ...(publication.status === "published" || publication.status === "superseded"
      ? {
          publishId: publication.publishId,
          ...(publication.status === "published" ? { url: publication.url } : {}),
        }
      : {}),
  }));
}

/**
 * Whether the worker should raise its own generic turn error because the
 * workspace did not settle completely.
 *
 * Answering this is a conversation decision, never a durable one: the receipt
 * stage and the `settlement_failed` terminal state are written from the receipt
 * regardless of what this returns. It says only whether a *second*, generic
 * message would tell the user something the settlement notice has not already
 * told them precisely.
 *
 * It stays silent for a settlement whose sole defect is loss -- whether the
 * receipt can name every unsaved path or only count them -- and for a turn that
 * already stopped for a real reason (an error, Stop, or a budget pause), because
 * that reason is the honest one to report. A failed pull, an incomplete manifest
 * and a failed project sync are not loss-only and keep their error.
 */
export function shouldSynthesizeSettlementTurnError(input: {
  receipt: WorkspaceSettlementReceipt | null;
  postTurnError: unknown;
  streamError: unknown;
  doneError: unknown;
  aborted: boolean;
  budgetPaused: boolean;
}): boolean {
  if (input.postTurnError || input.streamError || input.doneError || input.aborted || input.budgetPaused) {
    return false;
  }
  if (!input.receipt || input.receipt.stage === "complete") return false;
  return !isLossOnlySettlementFailure(input.receipt);
}

export function buildPostProviderProjectFilesReceipt(input: {
  receipt: WorkspaceSettlementReceipt;
  projectFilesStatus: "completed" | "failed";
  projectFiles: WorkspaceSyncResult | null;
}): WorkspaceSettlementReceipt {
  const syncResult = input.projectFiles;
  const projectSkips = syncResult ? skipsFromHistogram(syncResult.skipped, syncResult.skippedFiles ?? []) : [];
  const withheld = failedTurnWithheldMutations(input.receipt.projectFiles);
  if (withheld.length > 0) {
    projectSkips.push({
      reason: "failed_turn_mutation_withheld",
      count: withheld.length,
      paths: withheld.map((file) => file.path),
    });
  }
  // A publish failure's ambiguous assets are the site's public URL paths
  // ("/assets/app.css"), not project paths, so they never enter the receipt's
  // project path table; the failure message already names them.
  const publicationFailures = (syncResult?.autoPublishFailures ?? []).map(({ path, message }) => ({ path, message }));
  return buildWorkspaceSettlementReceipt({
    pull: input.receipt.pull,
    projectFiles: {
      ...input.receipt.projectFiles,
      status: input.projectFilesStatus,
      syncedPaths: syncResult?.confirmedPaths ?? [],
      updatedPaths: syncResult?.syncedPaths ?? [],
      deletedPaths: syncResult ? [...syncResult.deletedPaths, ...syncResult.deletedFolderPaths] : [],
      skipped:
        input.projectFilesStatus === "failed" && !syncResult
          ? [...projectSkips, failedSettlementStepSkip("project_sync_failed")]
          : projectSkips,
    },
    publications:
      input.projectFilesStatus === "failed"
        ? {
            status: "failed",
            artifacts: syncResult ? publications(syncResult) : [],
            failures: publicationFailures,
          }
        : {
            status:
              input.receipt.projectFiles.mode === "failed"
                ? "withheld"
                : publicationFailures.length === 0
                  ? "completed"
                  : "failed",
            artifacts: syncResult ? publications(syncResult) : [],
            failures: publicationFailures,
          },
  });
}

export function buildPostProviderWorkspaceReceipt(input: {
  pullRequired: boolean;
  pull: WorkspaceBridgeResult | null;
  /** Null pull is pending at provider-commit time and failed only after an attempted pull. */
  nullPullStatus: "pending" | "failed";
  syncMode: "successful" | "failed";
  touchedFiles: readonly TurnTouchedFile[];
  projectFilesStatus: "pending" | "completed" | "failed";
  projectFiles: WorkspaceSyncResult | null;
}): WorkspaceSettlementReceipt {
  const pullResult = input.pull;
  const pendingReceipt = buildWorkspaceSettlementReceipt({
    pull: pullResult
      ? {
          status: pullResult.completion,
          manifestComplete: pullResult.truncation?.manifestComplete ?? pullResult.completion === "completed",
          truncation: pullResult.truncation
            ? {
                kind: pullResult.truncation.kind,
                fileCountCap: pullResult.truncation.fileCountCap,
                totalCap: pullResult.truncation.totalCap,
                oversized: pullResult.truncation.oversized,
                manifestEntryCap: pullResult.truncation.manifestEntryCap,
                manifestBytesCap: pullResult.truncation.manifestBytesCap,
                directoryCap: pullResult.truncation.directoryCap,
                ...(pullResult.truncation.scanEntryCap !== undefined
                  ? { scanEntryCap: pullResult.truncation.scanEntryCap }
                  : {}),
                ...(pullResult.truncation.readFailed !== undefined
                  ? { readFailed: pullResult.truncation.readFailed }
                  : {}),
                ...(pullResult.truncation.transferFailed !== undefined
                  ? { transferFailed: pullResult.truncation.transferFailed }
                  : {}),
                ...(pullResult.truncation.roundsAttempted !== undefined
                  ? { roundsAttempted: pullResult.truncation.roundsAttempted }
                  : {}),
              }
            : null,
          changedPaths: pullResult.changedPaths,
          deletedPaths: pullResult.deletedPaths,
          skipped: pullSkips(pullResult),
        }
      : {
          status: input.pullRequired ? input.nullPullStatus : "not_required",
          manifestComplete: !input.pullRequired,
          truncation: null,
          changedPaths: [],
          deletedPaths: [],
          skipped:
            input.pullRequired && input.nullPullStatus === "failed" ? [failedSettlementStepSkip("pull_failed")] : [],
        },
    projectFiles: {
      status: "pending",
      mode: input.syncMode,
      manifest: input.touchedFiles.map((file) => ({
        path: file.path,
        deleted: file.deleted,
        kind: file.kind ?? "file",
      })),
      syncedPaths: [],
      updatedPaths: [],
      deletedPaths: [],
      skipped: [],
    },
    publications: { status: "pending", artifacts: [], failures: [] },
  });
  if (input.projectFilesStatus === "pending") return pendingReceipt;
  return buildPostProviderProjectFilesReceipt({
    receipt: pendingReceipt,
    projectFilesStatus: input.projectFilesStatus,
    projectFiles: input.projectFiles,
  });
}

export interface ExecutePostProviderSettlementInput {
  receipt: WorkspaceSettlementReceipt;
  persistReceipt(receipt: WorkspaceSettlementReceipt): Promise<WorkspaceSettlementReceipt | null>;
  settleSuccessful?(): Promise<AgentSuccessfulTurnResult | null>;
  settleFailed?(): Promise<WorkspaceSyncResult | null | void>;
  /** Published after a failed or stopped turn saves its files (e.g. which files it saved over). */
  failedTurnNotice?: string | null;
  publishTurnNotice?(notice: string): Promise<void>;
  /**
   * Aborts when the project save lock is lost. The settle callbacks stop before
   * their next Files write, and no final receipt is written, so the turn stays
   * owed and settlement recovery finishes it under the lock.
   */
  saveFence?: AbortSignal;
}

export interface ExecutePostProviderSettlementResult {
  durable: boolean;
  receipt: WorkspaceSettlementReceipt | null;
  workspaceSync: WorkspaceSyncResult | null;
  postTurnError: unknown;
}

export function createPostProviderSettlementPersistence(input: {
  pool: PgPool | undefined;
  owed: boolean;
  sessionId: string;
  turnId: string;
  log: Pick<Logger, "warn">;
}): {
  persistReceipt(receipt: WorkspaceSettlementReceipt): Promise<WorkspaceSettlementReceipt | null>;
  finish(state: "settled" | "settlement_failed"): Promise<boolean>;
} {
  let ackSafe = !input.owed;
  return {
    async persistReceipt(receipt) {
      if (!input.owed || !input.pool) return receipt;
      return saveTurnSettlementReceipt(input.pool, {
        sessionId: input.sessionId,
        turnId: input.turnId,
        receipt,
      }).catch((error) => {
        input.log.warn("settlement receipt save failed", {
          session_id: input.sessionId,
          error: String(error),
        });
        return null;
      });
    },
    async finish(state) {
      if (!input.owed || !input.pool) return ackSafe;
      const proof = await finishTurnSettlement(input.pool, {
        sessionId: input.sessionId,
        turnId: input.turnId,
        state,
      }).catch((error) => {
        input.log.warn("settlement finish failed", {
          session_id: input.sessionId,
          state,
          error: String(error),
        });
        return null;
      });
      ackSafe = proof?.outcome === "transitioned" || proof?.outcome === "already_terminal";
      if (!ackSafe) {
        input.log.warn("turn settlement remains non-terminal; queue delivery will be retried", {
          session_id: input.sessionId,
          state,
          outcome: proof?.outcome ?? "write_failed",
        });
      }
      return ackSafe;
    },
  };
}

/**
 * Own the durable project half of post-provider settlement.
 *
 * The provider reply already carries the exact manifest. This executor advances
 * that same receipt through pull and project projection without ever treating a
 * missing callback result as proof that files were saved.
 */
export async function executePostProviderSettlement(
  input: ExecutePostProviderSettlementInput,
): Promise<ExecutePostProviderSettlementResult> {
  let workspaceSync: WorkspaceSyncResult | null = null;
  let postTurnError: unknown = null;
  try {
    if (input.receipt.projectFiles.mode === "failed") {
      workspaceSync = (await input.settleFailed?.()) ?? null;
      if (input.failedTurnNotice) await input.publishTurnNotice?.(input.failedTurnNotice);
    } else {
      const result = (await input.settleSuccessful?.()) ?? null;
      workspaceSync = result?.workspaceSync ?? null;
      postTurnError = result?.postTurnError ?? null;
      if (result?.turnNotice) await input.publishTurnNotice?.(result.turnNotice);
    }
  } catch (error) {
    postTurnError = error;
  }
  if (input.saveFence?.aborted) return { durable: false, receipt: null, workspaceSync, postTurnError };

  const finalReceipt = await input.persistReceipt(
    buildPostProviderProjectFilesReceipt({
      receipt: input.receipt,
      projectFilesStatus: workspaceSync ? "completed" : "failed",
      projectFiles: workspaceSync,
    }),
  );
  return {
    durable: finalReceipt !== null,
    receipt: finalReceipt,
    workspaceSync,
    postTurnError,
  };
}
