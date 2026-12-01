import type { SandboxBackend, SandboxPersistentReplacementAuthorization } from "@/sandbox/backend.ts";
import { probeVercelSandboxPresenceByName, VercelSandboxBackend } from "@/sandbox/backends/vercel.ts";
import { type AcquiredChat, acquireChatSandbox, grantChatSandboxProviderTokens } from "@/sandbox/lifecycle.ts";
import type { SandboxWarmLeaseManager, WarmLeaseCheckout } from "@/sandbox/warm-lease.ts";
import { sandboxEgressAllowDomains } from "./sandbox-turn-policy.ts";

interface VercelSandboxTurnCheckoutInput {
  leaseManager: SandboxWarmLeaseManager;
  sessionId: string;
  turnId: string;
  taskId: string;
  projectId: string | null;
  userId: string;
  snapshotId: string | null;
  proxyPublicBaseUrl: string | null | undefined;
  signal: AbortSignal;
  recoveryGeneration?: 0 | 1 | "provider_admitted";
  recoveryOwner?: string;
  persistentReplacementAuthorization?: SandboxPersistentReplacementAuthorization;
  /** Test seams for pinning the checkout contract without provisioning a paid sandbox. */
  backend?: SandboxBackend;
  acquire?: typeof acquireChatSandbox;
}

export type VercelSandboxTurnAcquireInput = Omit<
  VercelSandboxTurnCheckoutInput,
  "leaseManager" | "recoveryGeneration"
> & {
  recoveryGeneration?: 0 | 1;
  isRuntimeSessionOwned?: (runtimeSessionId: string) => boolean;
};

/**
 * Acquire the exact server-authorized Vercel runtime for an initial or
 * replacement generation, and grant it provider authority.
 *
 * The grant is a separate, visible step. A caller that needs a sandbox but not
 * the right to run a provider — settlement-only recovery — uses
 * `acquireSettlementSandbox` instead and never reaches this function.
 */
export async function acquireVercelSandboxTurn(input: VercelSandboxTurnAcquireInput): Promise<AcquiredChat> {
  const acquire = input.acquire ?? acquireChatSandbox;
  const recoveryGeneration = input.recoveryGeneration ?? 0;
  const acquired = await acquire({
    backend: input.backend ?? new VercelSandboxBackend(),
    taskId: input.taskId,
    projectId: input.projectId,
    snapshotId: input.snapshotId,
    egressAllowDomains: sandboxEgressAllowDomains(),
    runScope: input.sessionId,
    turnScope: input.turnId,
    recoveryGeneration,
    recoveryOwner: input.recoveryOwner,
    signal: input.signal,
    isRuntimeSessionOwned: input.isRuntimeSessionOwned,
    persistentReplacementAuthorization: input.persistentReplacementAuthorization,
  });
  return grantChatSandboxProviderTokens(acquired, {
    runScope: input.sessionId,
    turnScope: input.turnId,
    recoveryGeneration,
    recoveryOwner: input.recoveryOwner,
  });
}

export const SANDBOX_PROVIDER_REPLAY_REFUSED_MESSAGE =
  "Sandbox provider work was already admitted for this turn; refusing worker redelivery";

/**
 * A DELIBERATE, terminal refusal: the provider already did (and already billed)
 * work for this turn, so the worker must not run it a second time. It is not a
 * fault and it is not retryable — re-delivering only reproduces this same
 * refusal. Typed so the queue loop can settle-and-ack instead of treating it as
 * a generic crash: as a plain Error it burned all three deliveries in ~1.1s,
 * each one counted as a consecutive session failure, so a single worker restart
 * pushed `failure_count` straight to the runaway-guard cap and archived the
 * session (measured on prod: 135 of 525 sessions sat at exactly 3).
 */
export class SandboxProviderReplayRefusedError extends Error {
  constructor() {
    super(SANDBOX_PROVIDER_REPLAY_REFUSED_MESSAGE);
    this.name = "SandboxProviderReplayRefusedError";
  }
}

/** Acquire or re-attest the session's warm Vercel sandbox under the owning turn signal. */
export function checkoutVercelSandboxTurn(input: VercelSandboxTurnCheckoutInput): Promise<WarmLeaseCheckout> {
  if (input.recoveryGeneration === "provider_admitted") {
    throw new SandboxProviderReplayRefusedError();
  }
  if ((input.recoveryGeneration === 1) !== Boolean(input.recoveryOwner)) {
    throw new Error("Sandbox recovery checkout requires one durable execution owner");
  }
  const { leaseManager, recoveryGeneration = 0, ...acquireInput } = input;
  return leaseManager.checkout({
    sessionId: input.sessionId,
    taskId: input.taskId,
    userId: input.userId,
    turnId: input.turnId,
    recoveryGeneration,
    recoveryOwner: input.recoveryOwner,
    acquire: (ownership) => acquireVercelSandboxTurn({ ...acquireInput, ...ownership, recoveryGeneration }),
    probeRetainedPresence: ({ sandboxName, expectedOwner, signal }) =>
      probeVercelSandboxPresenceByName({ taskId: input.taskId, sandboxName, expectedOwner, signal }),
    signal: input.signal,
  });
}
