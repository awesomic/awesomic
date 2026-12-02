import { ProviderSubscriptionTurnError } from "@/agent/provider-auth/errors.ts";
import {
  assertManagedCodexRuntime,
  isManagedCodexRoute,
  resolveManagedCodexRoute,
} from "@/agent/provider-auth/managed-codex-route.ts";
import { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";
import type { AgentWorkerDeps } from "./agent-worker.ts";

/** Bind managed upstream, personal auth, continuity and payer before provider work. */
export async function resolveTurnProviderRouting(
  deps: Pick<AgentWorkerDeps, "pool" | "providerAuthRuntime" | "checkQuota">,
  turn: {
    sessionId: string;
    taskId: string;
    messageId: string;
    provider: AgentProviderId;
    model: string;
    personalAuthEligible: boolean;
    /** False for a Talent brief: Studio funds it, so no Agent quota stops or bounds it. */
    enforceQuota?: boolean;
    authSourceOverride?: "studio";
    runtimeBackendKind: RuntimeBackendKind;
    runnerUnavailable: boolean;
  },
  taskOwnerId: string | null,
  teamId: string | null,
) {
  const managed = deps.pool ? await resolveManagedCodexRoute(deps.pool, turn) : null;
  const snapshot = managed?.snapshot ?? null;
  if (!turn.runnerUnavailable) {
    assertManagedCodexRuntime({ managedCodexRoute: isManagedCodexRoute(snapshot?.route), ...turn });
  }
  const auth =
    deps.providerAuthRuntime && (turn.provider === "claude" || turn.provider === "codex")
      ? await deps.providerAuthRuntime.resolveSelection({
          messageId: turn.messageId,
          sessionId: turn.sessionId,
          taskId: turn.taskId,
          provider: turn.provider,
          model: turn.model,
          personalAuthEligible: turn.personalAuthEligible,
          authSourceOverride: turn.authSourceOverride,
          ...(isManagedCodexRoute(snapshot?.route) ? { managedCodexRoute: true } : {}),
          runtimeBackendKind: turn.runtimeBackendKind,
        })
      : null;
  const selection = auth?.selection ?? null;
  // The owner's connection lacks the acknowledgement this placement requires
  // (only a persistent project runner asks for more than v1). The turn does not
  // run: the worker settles it as a pre-turn refusal, whose terminal lifecycle
  // carries `risk_ack_required` and the provider, so the chat shows the
  // provider-auth card instead of a generic failure.
  // A reused personal selection (a redelivered turn) can lack it too. The
  // refusal names the account it is about, so the card can tell its owner which.
  const providerAuthRefusal =
    selection?.selection_reason === "risk_ack_required" || auth?.riskAckRequired === true
      ? new ProviderSubscriptionTurnError(
          ProviderSubscriptionErrorCode.RiskAckRequired,
          auth?.riskAckAccountId ? { accountId: auth.riskAckAccountId } : {},
        )
      : null;
  const actorUserId = snapshot?.actorUserId ?? selection?.actor_user_id_snapshot ?? taskOwnerId;
  // Cache a promise, not an optimistic read flag: concurrent callers share the
  // same quota verdict and a failed read never becomes an allowed/null result.
  let quota: Promise<Awaited<ReturnType<NonNullable<AgentWorkerDeps["checkQuota"]>>> | null> | undefined;
  return {
    snapshot,
    selection,
    providerAuthRefusal,
    actorUserId,
    resetProviderContinuity: managed?.resetProviderContinuity === true || auth?.resetProviderContinuity === true,
    readQuotaVerdict() {
      if (turn.enforceQuota === false) return Promise.resolve(null);
      quota ??= deps.checkQuota && actorUserId ? deps.checkQuota(actorUserId, teamId) : Promise.resolve(null);
      return quota;
    },
  };
}
