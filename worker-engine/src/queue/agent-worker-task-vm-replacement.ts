import type { TurnTimingMarks } from "@/agent/turn-timing.ts";
import type { PgPool } from "@/db/pool.ts";
import type { UsageContext } from "@/monitoring/cost-aggregator.ts";
import type { AgentFilesystemPolicy } from "@/runtime/agent-filesystem-policy.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import { probeVercelSandboxPresenceByName } from "@/sandbox/backends/vercel.ts";
import type { seedSandboxCapabilities } from "@/sandbox/capabilities-seed.ts";
import type { WorkspaceBridgeResult } from "@/sandbox/file-bridge.ts";
import type { AcquiredChat } from "@/sandbox/lifecycle.ts";
import { projectIdFromProjectVmName } from "@/sandbox/project-vm-name.ts";
import type { SandboxTimeoutHeartbeat } from "@/sandbox/timeout-heartbeat.ts";
import { startSandboxTimeoutHeartbeat } from "@/sandbox/timeout-heartbeat.ts";
import type { SandboxWarmLeaseManager, WarmLeaseCheckout } from "@/sandbox/warm-lease.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";
import type { TaskVmRecoveryLifecycle } from "./agent-worker-task-vm-recovery.ts";
import { admitRecoveredSandboxWorkspace } from "./sandbox-recovery-admission.ts";
import { acquireVercelSandboxTurn } from "./sandbox-turn-checkout.ts";
import { claimSandboxTurnRecovery, type SandboxRecoveryClaimState } from "./sandbox-turn-provider-admission.ts";
import type { SandboxWorkspaceSeedDependencies } from "./sandbox-workspace-seed.ts";

export type TaskVmReplacementOutcome = "replaced" | "sandbox_present" | "provider_admitted" | "already_claimed";

interface TaskVmReplacementDependencies {
  probePresence?: typeof probeVercelSandboxPresenceByName;
  claimRecovery?: typeof claimSandboxTurnRecovery;
  acquireReplacement?: typeof acquireVercelSandboxTurn;
  admitWorkspace?: typeof admitRecoveredSandboxWorkspace;
  seedCapabilities?: typeof seedSandboxCapabilities;
  seedDependencies?: SandboxWorkspaceSeedDependencies;
}

/**
 * Own the exact-absence replacement sequence for one running task VM.
 *
 * The worker retains its surrounding turn state through narrow callbacks, while
 * this helper keeps the proof, claim, replacement, restore, and quarantine
 * ordering together and testable outside the 4k-line consumer loop.
 */
export async function replaceVanishedTaskVm(input: {
  pool: PgPool;
  manager: SandboxWarmLeaseManager;
  runtimeBackendKind: RuntimeBackendKind;
  checkout: WarmLeaseCheckout | null;
  current: AcquiredChat | null;
  sessionId: string;
  turnId: string;
  taskId: string;
  projectId: string | null;
  userId: string;
  snapshotId: string | null;
  proxyPublicBaseUrl: string | null | undefined;
  signal: AbortSignal;
  workspaceDir: string;
  provider: AgentProviderId;
  chatContextRoot: string | null | undefined;
  filesystemPolicy: AgentFilesystemPolicy | null | undefined;
  timingMarks: TurnTimingMarks;
  usageContext: UsageContext;
  turnUsageContexts: Map<string, UsageContext>;
  sessionUsageContexts: Map<string, UsageContext>;
  recoveryLifecycle: TaskVmRecoveryLifecycle;
  retireScriptedTurn(): Promise<void>;
  closeCursorForRecovery?(): Promise<void>;
  activateCursorSandbox?(proxyToken: string | undefined, sandboxName: string): Promise<void>;
  stopHeartbeat(): void;
  replaceHeartbeat(heartbeat: SandboxTimeoutHeartbeat): void;
  onReplacementOwned(checkout: WarmLeaseCheckout): void;
  onReplacementDiscarded(): void;
  onWorkspaceBridgeUnsafe(): void;
  onWorkspaceAdmitted(pushed: WorkspaceBridgeResult): void;
  onLifecyclePhase(phase: "running" | "reconnecting"): void;
  onHeartbeatError(error: unknown): void;
  dependencies?: TaskVmReplacementDependencies;
}): Promise<TaskVmReplacementOutcome> {
  input.onLifecyclePhase("reconnecting");
  const checkout = input.checkout;
  const current = input.current;
  if (!checkout || !current || input.runtimeBackendKind !== "vercel") {
    throw new Error("Sandbox replacement ownership is unavailable");
  }
  // A crashed shared project VM is never replaced under one turn: every
  // attached turn fails honestly and the next acquire creates a fresh VM.
  if (projectIdFromProjectVmName(current.sandboxName) !== null) {
    input.onLifecyclePhase("running");
    return "sandbox_present";
  }

  const presence = await (input.dependencies?.probePresence ?? probeVercelSandboxPresenceByName)({
    taskId: input.taskId,
    sandboxName: current.sandboxName,
    expectedOwner: {
      runtimeSessionId: current.sandbox.runtimeSessionId,
      baseSnapshotId: current.sandbox.baseSnapshotId,
      workspaceRestoreState: current.sandbox.workspaceRestoreState,
    },
    signal: input.signal,
  });
  if (presence === "present") {
    input.onLifecyclePhase("running");
    return "sandbox_present";
  }

  input.stopHeartbeat();
  const recoveryClaim: SandboxRecoveryClaimState = await (
    input.dependencies?.claimRecovery ?? claimSandboxTurnRecovery
  )(input.pool, {
    sessionId: input.sessionId,
    turnId: input.turnId,
  });
  if (recoveryClaim.state !== "claimed") {
    input.onLifecyclePhase("running");
    return recoveryClaim.state;
  }
  await input.recoveryLifecycle.start();

  // Exact absence proves the old private root is gone. Retire its local
  // one-use marker before canonical workspace restore, so the retry must
  // materialize a fresh command/contract in the replacement sandbox.
  await input.retireScriptedTurn();
  await input.closeCursorForRecovery?.();
  const replacement = await input.manager.replaceVanished({
    checkout,
    turnId: input.turnId,
    signal: input.signal,
    proveAbsent: async () => "not_found",
    acquire: () =>
      (input.dependencies?.acquireReplacement ?? acquireVercelSandboxTurn)({
        sessionId: input.sessionId,
        turnId: input.turnId,
        taskId: input.taskId,
        projectId: input.projectId,
        userId: input.userId,
        snapshotId: input.snapshotId,
        proxyPublicBaseUrl: input.proxyPublicBaseUrl,
        signal: input.signal,
        recoveryGeneration: 1,
        recoveryOwner: recoveryClaim.recoveryOwner,
      }),
  });
  if (replacement === "sandbox_present") {
    input.onLifecyclePhase("running");
    await input.recoveryLifecycle.reconnected();
    return replacement;
  }

  input.onReplacementOwned(replacement);
  const replacementAcquisition = replacement.acq;
  const replacementUsageContext: UsageContext = {
    ...input.usageContext,
    authSource: "studio",
    fundingSource: "studio",
  };
  input.turnUsageContexts.set(`${input.sessionId}:${replacement.generation}`, replacementUsageContext);
  input.sessionUsageContexts.set(input.sessionId, replacementUsageContext);
  input.replaceHeartbeat(
    startSandboxTimeoutHeartbeat(replacementAcquisition.sandbox, {
      onError: input.onHeartbeatError,
    }),
  );

  try {
    await input.activateCursorSandbox?.(
      replacementAcquisition.proxyTokens?.llmCursor ?? replacementAcquisition.proxyToken,
      replacementAcquisition.sandboxName,
    );
    input.signal.throwIfAborted();
    const pushed = await (input.dependencies?.admitWorkspace ?? admitRecoveredSandboxWorkspace)({
      sandbox: replacementAcquisition.sandbox,
      workspaceDir: input.workspaceDir,
      provider: input.provider,
      chatContextRoot: input.chatContextRoot,
      filesystemPolicy: input.filesystemPolicy,
      marks: input.timingMarks,
      seedDependencies: input.dependencies?.seedDependencies,
      ...(input.dependencies?.seedCapabilities ? { seedCapabilities: input.dependencies.seedCapabilities } : {}),
    });
    input.onWorkspaceAdmitted(pushed);
  } catch (error) {
    input.onWorkspaceBridgeUnsafe();
    const recoverySandbox = replacementAcquisition.sandbox;
    let quarantineResult: Awaited<ReturnType<SandboxWarmLeaseManager["quarantine"]>>;
    try {
      quarantineResult = await input.manager.quarantine(replacement, {
        markQuarantined: async () => {
          if (recoverySandbox.workspaceRestoreState !== "incomplete") {
            throw new Error("Recovered persistent sandbox workspace restore quarantine state is uncertain");
          }
        },
        destroyImmediately: true,
      });
    } finally {
      input.stopHeartbeat();
    }
    if (quarantineResult?.destroyed !== true) {
      throw new Error("Recovered persistent sandbox workspace restore quarantine did not destroy the lease", {
        cause: error,
      });
    }
    input.onReplacementDiscarded();
    throw error;
  }

  input.signal.throwIfAborted();
  input.onLifecyclePhase("running");
  await input.recoveryLifecycle.reconnected();
  return "replaced";
}
