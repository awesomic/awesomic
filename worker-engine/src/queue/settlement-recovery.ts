/**
 * Settlement-only recovery for a turn whose provider already ran.
 *
 * NOTE ON NAMING — this module and `agent/turn-settlement.ts` are NOT the same
 * concern and must not be merged. That one classifies a turn's product outcome
 * (did the work satisfy the user). This one owns the durable second STAGE of a
 * turn: pulling workspace and private chat context out of the sandbox after the
 * reply is already saved.
 *
 * When redelivery finds a turn owing settlement, the provider has already run
 * and already billed. This path finishes the saving step and nothing else. It
 * is deliberately the only caller of `acquireSettlementSandbox`, and it is
 * structurally unable to reach provider authority: it imports no token grant,
 * no admission ledger, no provider registry, and no warm-lease checkout. The
 * zero-authority tests scan this module's executable code for all of them.
 */

import {
  mergeTurnTouchedFilesWithWorkspacePull,
  type TurnTouchedFile,
  workspacePullAuthorityFromResult,
} from "@/agent/turn-touched-files.ts";
import { isClaimedProjectWorkspace } from "@/agent/workspace.ts";
import {
  buildWorkspaceOverwriteNotice,
  buildWorkspaceRecoveredKeptNotice,
  buildWorkspaceRecoveredUnverifiedNotice,
  buildWorkspaceStaleBaseConflictNotice,
  combineWorkspaceTurnNotices,
} from "@/agent/workspace-pull-truncation-notice.ts";
import {
  buildWorkspaceSettlementReceipt,
  type WorkspaceSettlementReceipt,
} from "@/agent/workspace-settlement-receipt.ts";
import {
  buildSiteAutoPublishFailureNotice,
  countPublishedSiteUpdates,
  type WorkspaceSyncResult,
} from "@/agent/workspace-sync.ts";
import type { PgPool } from "@/db/pool.ts";
import { listRecoveryPathHistories } from "@/project-files/drive-mirror-files-store.ts";
import { agentFilesystemPolicyWorkingRoot } from "@/runtime/agent-filesystem-policy.ts";
import { findSandboxPersistentReplacementError, type SandboxHandle } from "@/sandbox/backend.ts";
import { WorkspaceBridgeContextIncompleteError } from "@/sandbox/bridge-diagnosis.ts";
import { recordTurnBridgeDiagnosis } from "@/sandbox/bridge-diagnosis-store.ts";
import { pullWorkspaceFromSandbox } from "@/sandbox/file-bridge.ts";
import { releaseChatSandbox } from "@/sandbox/lifecycle.ts";
import type { WorkspaceBaselineLostHistoryLoader } from "@/sandbox/workspace-baseline-lost-recovery.ts";
import { loadWorkspacePushBaseline } from "@/sandbox/workspace-push-baseline-store.ts";
import { createLogger } from "@/shared/logger.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import {
  buildPostProviderProjectFilesReceipt,
  buildPostProviderWorkspaceReceipt,
  failedSettlementStepSkip,
} from "./post-provider-settlement.ts";
import { acquireSettlementSandbox, SettlementProjectArchivedError } from "./settlement-sandbox-checkout.ts";
import { settleTurnTerminally } from "./terminal-session-settlement.ts";
import { initialTurnFilesystemPolicy } from "./turn-filesystem-policy.ts";
import { saveTurnSettlementReceipt } from "./turn-settlement-store.ts";

const log = createLogger("settlement-recovery");

export interface SettlementRecoveryInput {
  pool: PgPool;
  sessionId: string;
  turnId: string;
  taskId: string;
  projectId?: string | null;
  workspaceDir: string;
  chatContextRoot: string | null;
  snapshotId: string | null;
  /** Durable provider manifest and last known settlement boundary. */
  receipt?: WorkspaceSettlementReceipt;
  signal: AbortSignal;
  /**
   * The turn ran on the project Drive: its files are already on the Drive and
   * Files follows the Drive, so no pull into the host copy is owed. An owed
   * pull means the manifest is unknown, and `settleWorkspace` is asked for the
   * whole project instead.
   */
  projectOnDrive?: boolean;
  /** Main supplies the same canonical project sync/publish projection as the live path. */
  settleWorkspace?: (input: {
    mode: "successful" | "failed";
    touchedFiles: readonly TurnTouchedFile[];
    /** A Drive turn whose manifest was never recorded: settle the whole project. */
    wholeProject: boolean;
  }) => Promise<WorkspaceSyncResult | null | void>;
  /** Tell the chat which files the recovered save replaced or kept, as the live save does. */
  publishTurnNotice?(notice: string): Promise<void>;
  /** Live delivery of the recovered turn's terminal lifecycle row. */
  publishEnvelope?: (envelope: AgentEventEnvelope) => void;
  /** Test seams; production uses the real acquisition and bridge. */
  acquire?: typeof acquireSettlementSandbox;
  pull?: typeof pullWorkspaceFromSandbox;
  release?: typeof releaseChatSandbox;
}

export interface ExhaustedSettlementRetirementInput {
  pool: PgPool;
  sessionId: string;
  turnId: string;
  taskId: string;
  projectId?: string | null;
  snapshotId: string | null;
  receipt?: WorkspaceSettlementReceipt;
  signal: AbortSignal;
  /** Live delivery of the terminal lifecycle row. */
  publishEnvelope?: (envelope: AgentEventEnvelope) => void;
  acquire?: typeof acquireSettlementSandbox;
  release?: typeof releaseChatSandbox;
}

export type SettlementRecoveryOutcome =
  | { outcome: "settled" }
  /** The bridge could not complete; the reply stays visible and is marked. */
  | { outcome: "settlement_failed" };

/**
 * The sandbox layer's `unsafe` replacement refusal: this provider-free acquire
 * cannot prove the same-name runtime may be retired, and no retry under the
 * same authority changes that verdict.
 */
function isUnsafeSandboxPersistentReplacementFailure(error: unknown): boolean {
  return (
    findSandboxPersistentReplacementError(error)?.disposition === "unsafe" ||
    // An archived or deleted chat/project never gets a VM back; retrying only repeats the refusal.
    error instanceof SettlementProjectArchivedError
  );
}

function logRetirementRefused(input: { sessionId: string; taskId: string }): void {
  log.error("settlement sandbox retirement refused as unsafe; terminalizing without retirement", {
    session_id: input.sessionId,
    task_id: input.taskId,
  });
}

/**
 * Where the turn's project tree and chat context live inside its sandbox, from
 * the same policy builder the turn started with. A runtime's paths differ from
 * the host's (`/vercel/sandbox/artifacts/...`); without them the recovery pull
 * runs its archive command in a host path the sandbox does not have and never
 * brings the turn's files back. The backend kind only shapes read-execute
 * roots, which this does not use.
 */
export function recoverySandboxRoots(input: {
  sandbox: Pick<SandboxHandle, "workspaceRoot">;
  taskId: string;
  sessionId: string;
  projectId: string | null;
  workspaceDir: string;
  chatContextRoot: string | null;
}): { sandboxProjectRoot: string; sandboxChatContextRoot?: string } | undefined {
  // A handle without a runtime root (a test double) keeps the host paths.
  if (!input.sandbox.workspaceRoot) return undefined;
  const policy = initialTurnFilesystemPolicy({
    runtimeBackendKind: "vercel",
    // Recovery always reopens a Vercel sandbox, so no runner version is
    // authoritative and the base runtime roots are the safe policy.
    runnerVersion: null,
    runtimeRoot: input.sandbox.workspaceRoot,
    workspaceModelEnabled: input.projectId !== null && isClaimedProjectWorkspace(input.projectId, input.workspaceDir),
    taskId: input.taskId,
    sessionId: input.sessionId,
    projectId: input.projectId,
    cwdPath: input.workspaceDir,
    chatContextRoot: input.chatContextRoot,
  });
  return {
    sandboxProjectRoot: agentFilesystemPolicyWorkingRoot(policy),
    ...(policy.kind === "agent_project_and_context_v1" ? { sandboxChatContextRoot: policy.contextRoot } : {}),
  };
}

/**
 * The Files history lookup failed. The recovery pull wrote no project file, so the
 * settlement stays owed and retries with its sandbox kept, instead of being
 * marked failed and the sandbox, the only copy of the turn's work, retired.
 */
export class SettlementRecoveryHistoryUnavailableError extends Error {
  constructor(cause: unknown) {
    super("Files history for the recovery pull is unavailable", { cause });
    this.name = "SettlementRecoveryHistoryUnavailableError";
  }
}

/**
 * What a baseline-less recovery compares the sandbox with. Only the project's
 * shared tree has sibling chats; a task tree (projectless, or a project without
 * the shared workspace) belongs to this chat alone, so it gets null and every
 * differing copy is written as its own work. Decided by the tree the turn
 * claimed, not by the project's current rollout flag, which may have changed since.
 */
export function recoveryHistoryLoader(input: {
  pool: PgPool;
  projectId: string | null;
  workspaceDir: string;
  sessionId: string;
  turnId: string;
}): WorkspaceBaselineLostHistoryLoader | null {
  const { pool, projectId, sessionId, turnId } = input;
  if (!projectId || !isClaimedProjectWorkspace(projectId, input.workspaceDir)) return null;
  return async (paths) => {
    try {
      return await listRecoveryPathHistories(pool, { projectId, sessionId, turnId, paths });
    } catch (error) {
      throw new SettlementRecoveryHistoryUnavailableError(error);
    }
  };
}

/**
 * The options a recovery pull runs with. The seed stored this turn's push
 * baseline in the same sandbox, so the stale-base guard keeps a sibling's newer
 * save and its deletions exactly as the live pull would. Without that baseline
 * (a sandbox seeded by an older worker, or a store that failed) recovery tells
 * the agent's own bytes from a stale pushed copy by each pulled path's Files
 * history, so the turn's work is saved instead of destroyed with the sandbox.
 * Recovery never deletes host files.
 */
export async function settlementRecoveryPullOptions(
  sandbox: SandboxHandle,
  workspaceDir: string,
  chatContextRoot: string | null,
  baselineLostHistory: WorkspaceBaselineLostHistoryLoader | null,
  sandboxRoots?: { sandboxProjectRoot: string; sandboxChatContextRoot?: string },
): Promise<NonNullable<Parameters<typeof pullWorkspaceFromSandbox>[2]>> {
  const pushDeletionBaseline = await loadWorkspacePushBaseline(sandbox, workspaceDir, chatContextRoot);
  return {
    allowHostDeletions: false,
    pushFailedPaths: [],
    ...(sandboxRoots ?? {}),
    ...(pushDeletionBaseline ? { pushDeletionBaseline } : {}),
    ...(!pushDeletionBaseline && baselineLostHistory ? { baselineLostHistory } : {}),
    ...(chatContextRoot ? { chatContextRoot } : {}),
  };
}

/**
 * Finish a turn's settlement. Never runs, resumes, or re-admits a provider.
 *
 * A durable bridge or projection failure is terminal only after the task-private
 * sandbox is permanently retired. Receipt persistence or retirement ambiguity
 * remains retryable because no terminal disposition is honest before both are
 * durable. The one exception is an `unsafe` replacement refusal: the sandbox
 * layer proved this provider-free acquire can never adopt the runtime, so a
 * retry only repeats the refusal. The runtime is preserved, not destroyed, and
 * the turn terminalizes with what its receipt already proves.
 */
export async function resumeTurnSettlement(input: SettlementRecoveryInput): Promise<SettlementRecoveryOutcome> {
  const acquire = input.acquire ?? acquireSettlementSandbox;
  const pull = input.pull ?? pullWorkspaceFromSandbox;
  const release = input.release ?? releaseChatSandbox;
  const persistReceipt = async (receipt: WorkspaceSettlementReceipt): Promise<WorkspaceSettlementReceipt> => {
    const persisted = await saveTurnSettlementReceipt(input.pool, {
      sessionId: input.sessionId,
      turnId: input.turnId,
      receipt,
    });
    if (!persisted) throw new Error("Workspace settlement receipt persistence did not converge");
    return persisted;
  };
  let manifest: TurnTouchedFile[] =
    input.receipt?.projectFiles.manifest.map((file) => ({
      path: file.path,
      deleted: file.deleted,
      kind: file.kind,
    })) ?? [];
  let receipt = input.receipt ?? null;
  let acquired: Awaited<ReturnType<typeof acquire>> | null = null;
  let pulledReceipt: WorkspaceSettlementReceipt | null = null;
  let retirementRefused = false;
  let pulledNotice: string | null = null;

  // Rolling upgrade: pre-receipt workers already wrote legitimate pending
  // settlement rows. NULL means the pull boundary is still owed, never that it
  // was attempted. Their successful reply implies successful projection mode;
  // the exact manifest is recovered from the pull result below.
  const pullStillOwed = receipt?.pull.status === "pending" || receipt === null;
  // A Drive turn never pulls into the host copy: nobody reads it, and its bytes
  // would be stale. Files takes the whole project from the Drive instead.
  const settleWholeDrive = input.projectOnDrive === true && pullStillOwed;
  if (settleWholeDrive) {
    pulledReceipt = buildPostProviderWorkspaceReceipt({
      pullRequired: false,
      pull: null,
      nullPullStatus: "pending",
      syncMode: receipt?.projectFiles.mode ?? "successful",
      touchedFiles: manifest,
      projectFilesStatus: "pending",
      projectFiles: null,
    });
  }
  try {
    if (pullStillOwed && !settleWholeDrive) {
      acquired = await acquire({
        taskId: input.taskId,
        projectId: input.projectId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        snapshotId: input.snapshotId,
        signal: input.signal,
      });
      // A replacement runtime holds none of this turn's work, so pulling from it
      // would transfer a clean tree, succeed, and report the turn saved.
      // `workspaceRestoreRequired` is the runtime-owned proof that this is a
      // replacement rather than the original task sandbox.
      if (acquired.sandbox.workspaceRestoreRequired === true) {
        throw new WorkspaceBridgeContextIncompleteError("pull", {
          phase: "sandbox_runtime_reached",
          reason: "sandbox_runtime_replaced",
          limits: { maxFiles: 0, maxBytes: 0, maxFileBytes: 0, enumerationTimeoutMs: 0 },
          selectedFiles: 0,
          selectedBytes: 0,
        });
      }
      const pulled = await pull(
        acquired.sandbox,
        input.workspaceDir,
        await settlementRecoveryPullOptions(
          acquired.sandbox,
          input.workspaceDir,
          input.chatContextRoot,
          recoveryHistoryLoader({
            pool: input.pool,
            projectId: input.projectId ?? null,
            workspaceDir: input.workspaceDir,
            sessionId: input.sessionId,
            turnId: input.turnId,
          }),
          recoverySandboxRoots({
            sandbox: acquired.sandbox,
            taskId: input.taskId,
            sessionId: input.sessionId,
            projectId: input.projectId ?? null,
            workspaceDir: input.workspaceDir,
            chatContextRoot: input.chatContextRoot,
          }),
        ),
      );
      // The runtime-owned proof above exists only where a tagged base snapshot
      // built the runtime; a plain-runtime replacement and a DigitalOcean
      // runtime cannot raise it, and their empty tree pulls cleanly too. The
      // turn's own durable manifest says what it wrote: when the runtime holds
      // no project file at all, none of that work is in it. A turn that wrote
      // no file proves nothing missing, and an unread tree is not an empty one.
      // Only a regular-file write counts; an entry without a kind predates the
      // field and is a file.
      const turnWroteFiles = manifest.some((file) => !file.deleted && (file.kind ?? "file") === "file");
      if (turnWroteFiles && pulled.sandboxProjectFiles === 0) {
        throw new WorkspaceBridgeContextIncompleteError("pull", {
          phase: "sandbox_runtime_reached",
          reason: "sandbox_workspace_empty",
          limits: { maxFiles: 0, maxBytes: 0, maxFileBytes: 0, enumerationTimeoutMs: 0 },
          selectedFiles: 0,
          selectedBytes: 0,
        });
      }
      pulledNotice = combineWorkspaceTurnNotices(
        buildWorkspaceStaleBaseConflictNotice(pulled.staleBaseConflictPaths),
        buildWorkspaceRecoveredUnverifiedNotice(pulled.recoveredUnverifiedPaths),
        buildWorkspaceRecoveredKeptNotice(pulled.recoveredKeptPaths),
        buildWorkspaceOverwriteNotice(pulled),
      );
      // An intentionally empty provider manifest still needs the ordinary pull
      // as its missing byte authority. Incomplete pulls retain known writes but
      // never authorize deletions.
      manifest = mergeTurnTouchedFilesWithWorkspacePull(
        input.workspaceDir,
        manifest,
        workspacePullAuthorityFromResult(true, pulled),
      );
      pulledReceipt = buildPostProviderWorkspaceReceipt({
        pullRequired: true,
        pull: pulled,
        nullPullStatus: "failed",
        syncMode: receipt?.projectFiles.mode ?? "successful",
        touchedFiles: manifest,
        projectFilesStatus: "pending",
        projectFiles: null,
      });
    }
  } catch (error) {
    // No project file was written and the sandbox still holds the turn's work: leave
    // the settlement owed for the worker's bounded retry, never mark it failed.
    if (error instanceof SettlementRecoveryHistoryUnavailableError) throw error;
    retirementRefused = isUnsafeSandboxPersistentReplacementFailure(error);
    if (error instanceof WorkspaceBridgeContextIncompleteError) {
      await recordTurnBridgeDiagnosis(input.pool, {
        sessionId: input.sessionId,
        turnId: input.turnId,
        error,
      }).catch((recordError) =>
        log.warn("settlement bridge diagnosis record failed", {
          session_id: input.sessionId,
          error: String(recordError),
        }),
      );
    }
    log.error("settlement resume failed", {
      session_id: input.sessionId,
      task_id: input.taskId,
      error: error instanceof Error ? error.name : "unknown",
    });
    const failedReceipt = receipt
      ? buildWorkspaceSettlementReceipt({
          pull: {
            ...receipt.pull,
            status: "failed",
            manifestComplete: false,
            skipped: [...receipt.pull.skipped, failedSettlementStepSkip("pull_failed")],
          },
          projectFiles: receipt.projectFiles,
          publications: receipt.publications,
        })
      : buildPostProviderWorkspaceReceipt({
          pullRequired: true,
          pull: null,
          nullPullStatus: "failed",
          syncMode: "successful",
          touchedFiles: [],
          projectFilesStatus: "failed",
          projectFiles: null,
        });
    receipt = await persistReceipt(failedReceipt);
  }

  // Persist outside the bridge catch. An applied-but-reply-lost CAS must escape
  // unchanged instead of being misclassified and overwritten as a pull failure.
  if (pulledReceipt) receipt = await persistReceipt(pulledReceipt);
  // After the receipt is durable, so a redelivery never pulls or tells twice.
  if (pulledNotice) {
    await input
      .publishTurnNotice?.(pulledNotice)
      .catch((error) =>
        log.warn("settlement recovery notice failed", { session_id: input.sessionId, error: String(error) }),
      );
  }

  if (receipt && receipt.projectFiles.status === "pending") {
    let sync: WorkspaceSyncResult | null = null;
    try {
      sync =
        (await input.settleWorkspace?.({
          mode: receipt.projectFiles.mode,
          touchedFiles: manifest,
          wholeProject: settleWholeDrive,
        })) ?? null;
    } catch (error) {
      log.error("settlement project projection failed", {
        session_id: input.sessionId,
        task_id: input.taskId,
        error: error instanceof Error ? error.name : "unknown",
      });
    }
    receipt = await persistReceipt(
      buildPostProviderProjectFilesReceipt({
        receipt,
        projectFilesStatus: sync ? "completed" : "failed",
        projectFiles: sync,
      }),
    );
    // A failed site publish leaves the receipt `complete` with no loss, which
    // shows no settlement notice, so say it here exactly as the live lanes do.
    // After the receipt is durable, so a redelivery never tells twice.
    const publishNotice = buildSiteAutoPublishFailureNotice(
      sync?.autoPublishFailures,
      countPublishedSiteUpdates(sync?.autoPublishResults),
    );
    if (publishNotice) {
      await input
        .publishTurnNotice?.(publishNotice)
        .catch((error) =>
          log.warn("settlement recovery notice failed", { session_id: input.sessionId, error: String(error) }),
        );
    }
  }

  // Permanent retirement is part of the durable transition, not cleanup after
  // it. A receipt-bearing retry that no longer owes a pull reacquires the task
  // name solely to retry exact destruction. Until this succeeds, the settlement
  // row and session remain non-terminal.
  if (!acquired && !retirementRefused) {
    try {
      acquired = await acquire({
        taskId: input.taskId,
        projectId: input.projectId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        snapshotId: input.snapshotId,
        signal: input.signal,
      });
    } catch (error) {
      if (!isUnsafeSandboxPersistentReplacementFailure(error)) throw error;
      retirementRefused = true;
    }
  }
  if (acquired) {
    try {
      await release(acquired, { permanent: true });
    } catch (releaseError) {
      log.error("settlement sandbox permanent retirement failed", {
        session_id: input.sessionId,
        error: String(releaseError),
      });
      throw releaseError;
    }
    acquired = null;
  } else {
    logRetirementRefused(input);
  }

  const state = receipt?.stage === "complete" ? "settled" : "settlement_failed";
  // Settle lifecycle before the settlement row goes terminal. Recovery is the
  // last owner of this turn, and `onlyIfInFlight` prevents it from reopening a
  // terminal result another owner already wrote.
  await settleTurnTerminally(
    { owner: "recovery", pool: input.pool, publishEnvelope: input.publishEnvelope },
    {
      kind: "recovery",
      sessionId: input.sessionId,
      taskId: input.taskId,
      turnId: input.turnId,
      state,
    },
  );
  return { outcome: state };
}

/**
 * Exhausted bridge retries have no provider or pull authority. Persist an
 * honest failed receipt, try once to permanently retire the task sandbox, then
 * terminalize. Only an ambiguous receipt write stays pending: a retirement
 * failure here is logged, because requeueing it is the unbounded loop.
 */
export async function retireExhaustedTurnSettlement(
  input: ExhaustedSettlementRetirementInput,
): Promise<SettlementRecoveryOutcome> {
  const acquire = input.acquire ?? acquireSettlementSandbox;
  const release = input.release ?? releaseChatSandbox;
  const failedPullReceipt = input.receipt
    ? buildWorkspaceSettlementReceipt({
        pull: {
          ...input.receipt.pull,
          status: "failed",
          manifestComplete: false,
          skipped: [...input.receipt.pull.skipped, failedSettlementStepSkip("pull_failed")],
        },
        projectFiles: input.receipt.projectFiles,
        publications: input.receipt.publications,
      })
    : buildPostProviderWorkspaceReceipt({
        pullRequired: true,
        pull: null,
        nullPullStatus: "failed",
        syncMode: "successful",
        touchedFiles: [],
        projectFilesStatus: "pending",
        projectFiles: null,
      });
  const failedReceipt = buildPostProviderProjectFilesReceipt({
    receipt: failedPullReceipt,
    projectFilesStatus: "failed",
    projectFiles: null,
  });
  const persisted = await saveTurnSettlementReceipt(input.pool, {
    sessionId: input.sessionId,
    turnId: input.turnId,
    receipt: failedReceipt,
  });
  if (!persisted) throw new Error("Exhausted workspace settlement receipt persistence did not converge");
  // A receipt that already reached `complete` (only retirement was owed) settles honestly.
  const state = persisted.stage === "complete" ? "settled" : "settlement_failed";

  // The budget is spent: retirement is best effort. A failed acquire or release
  // here must not requeue, or a deterministic failure loops forever.
  try {
    const acquired = await acquire({
      taskId: input.taskId,
      projectId: input.projectId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      snapshotId: input.snapshotId,
      signal: input.signal,
    });
    await release(acquired, { permanent: true });
  } catch (error) {
    log.error("exhausted settlement sandbox retirement failed; terminalizing without it", {
      session_id: input.sessionId,
      task_id: input.taskId,
      error: String(error),
    });
  }

  await settleTurnTerminally(
    { owner: "recovery", pool: input.pool, publishEnvelope: input.publishEnvelope },
    {
      kind: "recovery",
      sessionId: input.sessionId,
      taskId: input.taskId,
      turnId: input.turnId,
      state,
    },
  );
  return { outcome: state };
}
