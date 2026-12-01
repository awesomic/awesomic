/**
 * The Vercel runtime acquire step of one agent turn.
 *
 * Moved out of `agent-worker.ts` (past the 2,000-line bar) so the sandbox
 * identity, lease checkout and the durable `tasks.sandbox_name` write live in
 * one place. The turn keeps its own state: every value it must own the moment
 * it exists (the checkout, the heartbeat) reaches it through a callback, so a
 * failure later in this step still leaves the turn's `finally` holding them.
 */

import { withVercelAppTaskLock } from "@/api/routes/vercel-app-task-lock.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProviderAuthSelectionRow } from "@/integrations/provider-subscription-store.ts";
import type { UsageContext } from "@/monitoring/cost-aggregator.ts";
import type { ProjectVmLeases } from "@/sandbox/project-vm-lease.ts";
import {
  resolveStoredSandboxVmName,
  STORED_SANDBOX_VM_NAME_ACTIONS,
  type StoredSandboxVmNameAction,
} from "@/sandbox/project-vm-name.ts";
import { type SandboxTimeoutHeartbeat, startSandboxTimeoutHeartbeat } from "@/sandbox/timeout-heartbeat.ts";
import type { SandboxWarmLeaseManager, WarmLeaseCheckout } from "@/sandbox/warm-lease.ts";
import type { Logger } from "@/shared/logger.ts";
import type { RuntimeTurnLockLease } from "./runtime-turn-lock.ts";
import { checkoutVercelSandboxTurn, SandboxProviderReplayRefusedError } from "./sandbox-turn-checkout.ts";
import { sandboxQuotaBlock } from "./sandbox-turn-policy.ts";
import { sandboxProviderCheckoutGeneration } from "./sandbox-turn-provider-admission.ts";
import { authorizeStaleSandboxRetirement } from "./stale-sandbox-retirement-authorization.ts";
import { turnUsageAttribution } from "./turn-actor.ts";

/** Which VM a Vercel turn runs on, and what to do with the stored `tasks.sandbox_name`. */
export interface VercelTurnVm {
  /** Set for a project-mode chat: the turn runs on the project's shared `pvm-` VM. */
  projectVmProjectId: string | null;
  storedAction: StoredSandboxVmNameAction;
}

/**
 * A project-mode chat runs on its project's shared VM; projectless and legacy
 * task-mode chats keep their own. The durable name is ownership evidence: a
 * changed namespace fails closed. Only a per-chat VM name is ever stored; the
 * shared VM's name comes from `tasks.project_id`.
 */
export function resolveVercelTurnVm(input: {
  taskId: string;
  projectId: string | null;
  projectMode: boolean;
  storedSandboxName: string | null;
}): VercelTurnVm {
  const projectVmProjectId = input.projectMode && input.projectId ? input.projectId : null;
  return {
    projectVmProjectId,
    storedAction: resolveStoredSandboxVmName({ taskId: input.taskId, projectVmProjectId }, input.storedSandboxName),
  };
}

export interface VercelTurnRuntimeAcquireInput {
  pool: PgPool;
  leaseManager: SandboxWarmLeaseManager;
  sessionId: string;
  taskId: string;
  projectId: string | null;
  userId: string;
  turnId: string;
  storedSandboxName: string | null;
  vm: VercelTurnVm;
  /** Required when `vm.projectVmProjectId` is set. */
  projectVm?: {
    leases: ProjectVmLeases;
    lockLifecycleShared: () => Promise<RuntimeTurnLockLease>;
    abortTurn: (reason: Error) => void;
  };
  snapshotId: string | null;
  proxyPublicBaseUrl: string | null | undefined;
  signal: AbortSignal;
  runtimeTaskLockHeld: boolean;
  appRuntimeOperationLockPool?: Pick<PgPool, "connect">;
  checkoutGeneration?: typeof sandboxProviderCheckoutGeneration;
  readQuotaVerdict: () => Promise<{ allowed: boolean; blockReason?: string } | null>;
  providerAuthSelection: Pick<ProviderAuthSelectionRow, "id" | "actor_user_id_snapshot"> | null;
  turnActorUserId: string | null;
  turnUsageContexts: Map<string, UsageContext>;
  sessionUsageContexts: Map<string, UsageContext>;
  activateCursorSandbox?: (proxyToken: string | undefined, sandboxName: string) => Promise<void>;
  log: Pick<Logger, "warn">;
  onAcquireMs(ms: number): void;
  /** The turn owns the checkout from here on, even if a later step throws. */
  onCheckout(checkout: WarmLeaseCheckout): void;
  onHeartbeat(heartbeat: SandboxTimeoutHeartbeat): void;
}

/**
 * Re-check quota, check out the turn's Vercel lease, register its usage
 * context, start the timeout heartbeat and record the sandbox name once.
 */
export async function acquireVercelTurnRuntime(input: VercelTurnRuntimeAcquireInput): Promise<WarmLeaseCheckout> {
  // Re-check billing quota right before provisioning. The enqueue gate ran
  // earlier, but sandbox compute is post-paid, so a balance depleted since
  // then must not still spin up a billed microVM. Fail closed (the caller
  // records the failed turn + surfaces the reason to the user).
  const preAcquireQuota = await input.readQuotaVerdict();
  if (preAcquireQuota) {
    const block = sandboxQuotaBlock(preAcquireQuota);
    if (block) throw new Error(block);
  }
  const sandboxAcquireStartedAt = Date.now();
  const leaseIdentity = { sessionId: input.sessionId, taskId: input.taskId, userId: input.userId };
  input.leaseManager.assertSessionAvailable({ ...leaseIdentity, turnId: input.turnId });
  const checkoutAuthorization = await (input.checkoutGeneration ?? sandboxProviderCheckoutGeneration)(input.pool, {
    sessionId: input.sessionId,
    turnId: input.turnId,
  });
  const projectVmProjectId = input.vm.projectVmProjectId;
  // A shared project VM is never persistent, so there is no stale chat VM to retire here.
  const persistentReplacementAuthorization =
    input.storedSandboxName && !projectVmProjectId
      ? await authorizeStaleSandboxRetirement({
          pool: input.pool,
          taskId: input.taskId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          runtimeTaskLockHeld: input.runtimeTaskLockHeld,
          withAppRuntimeLock: (operation) =>
            withVercelAppTaskLock({
              pool: input.appRuntimeOperationLockPool ?? input.pool,
              taskId: input.taskId,
              operation,
            }),
        })
      : null;
  const recoveryGeneration =
    checkoutAuthorization === "provider_admitted" ? checkoutAuthorization : checkoutAuthorization.recoveryGeneration;
  const recoveryOwner =
    checkoutAuthorization === "provider_admitted" ? undefined : (checkoutAuthorization.recoveryOwner ?? undefined);
  const checkoutTurn = (): Promise<WarmLeaseCheckout> => {
    if (!projectVmProjectId) {
      return checkoutVercelSandboxTurn({
        leaseManager: input.leaseManager,
        ...leaseIdentity,
        projectId: input.projectId,
        turnId: input.turnId,
        recoveryGeneration,
        recoveryOwner,
        // Always use the base snapshot as the cold-create source; it carries the baked-in CLIs.
        snapshotId: input.snapshotId,
        // Broker origin for MCP/proxy wiring; product egress is full public (not allowlist-derived).
        proxyPublicBaseUrl: input.proxyPublicBaseUrl,
        signal: input.signal,
        persistentReplacementAuthorization: persistentReplacementAuthorization ?? undefined,
      });
    }
    // Provider work already admitted for this turn is never run twice, on any VM.
    if (recoveryGeneration === "provider_admitted") throw new SandboxProviderReplayRefusedError();
    if (!input.projectVm) throw new Error("Project VM turn acquire requires the project VM lease");
    return input.projectVm.leases.attach({
      projectId: projectVmProjectId,
      ...leaseIdentity,
      turnId: input.turnId,
      recoveryGeneration,
      recoveryOwner,
      signal: input.signal,
      lockLifecycleShared: input.projectVm.lockLifecycleShared,
      abortTurn: input.projectVm.abortTurn,
    });
  };
  const checkout = await checkoutTurn().finally(() => {
    input.onAcquireMs(Math.max(0, Date.now() - sandboxAcquireStartedAt));
  });
  input.onCheckout(checkout);
  const acq = checkout.acq;
  // Register the current generation immediately after checkout. Any
  // workspace/setup failure can finish a reused lease before root runtime
  // config is built; it must never inherit the prior turn's actor or
  // provider-auth selection.
  const currentStudioUsageContext: UsageContext = {
    sessionId: input.sessionId,
    // Compute is billed when the lease settles, to the team this turn was admitted against.
    turnMessageId: input.turnId,
    ...turnUsageAttribution(input.providerAuthSelection, input.turnActorUserId),
    authSource: "studio",
    fundingSource: "studio",
  };
  input.turnUsageContexts.set(`${input.sessionId}:${checkout.generation}`, currentStudioUsageContext);
  input.sessionUsageContexts.set(input.sessionId, currentStudioUsageContext);
  await input.activateCursorSandbox?.(acq.proxyTokens?.llmCursor ?? acq.proxyToken, acq.sandboxName);
  // The acquire timeout (lifecycle.ts) is a fixed budget; extend it on a
  // cadence so a long turn (deck build, video poll, slow Opus) isn't
  // killed mid-stream. Non-fatal if a beat fails — the next one retries.
  input.onHeartbeat(
    startSandboxTimeoutHeartbeat(acq.sandbox, {
      onError: (err) =>
        input.log.warn("sandbox timeout heartbeat extend failed", { task_id: input.taskId, error: String(err) }),
    }),
  );
  // `tasks.sandbox_name` is unique: every chat of a project shares one VM, so
  // only a per-chat VM name is ever written there.
  if (input.vm.storedAction === STORED_SANDBOX_VM_NAME_ACTIONS.Write && !projectVmProjectId) {
    await input.pool.query(`UPDATE tasks SET sandbox_name = $1 WHERE id = $2`, [acq.sandboxName, input.taskId]);
  }
  return checkout;
}
