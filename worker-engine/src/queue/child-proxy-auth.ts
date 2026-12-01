import type { AgentCallChildAuthRequest, AgentCallChildProviderAuth } from "@/agent/agent-call/runner.ts";
import type { ProviderAuthRuntime } from "@/agent/provider-auth/runtime.ts";
import { DEFAULT_MODEL_BY_PROVIDER } from "@/agent/turn-start.ts";
import type { UsageContext } from "@/monitoring/cost-aggregator.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";

export interface ChildProxyAuth {
  /** Whether a child of this provider would run on its own proxy; its route keeps that provider, as a root's does. */
  hasProxy(provider: AgentProviderId, model: string | undefined): Promise<boolean>;
  /** The child's own proxy for its provider, or null to keep it Studio-funded. */
  resolveAgentCallProviderAuth(request: AgentCallChildAuthRequest): Promise<AgentCallChildProviderAuth | null>;
  /** Where a child that ran on its own proxy bills its tokens; null for a Studio-funded child. */
  personalUsageContext(occurrenceId: string): UsageContext | null;
}

export interface ChildProxyAuthInput {
  runtime: Pick<ProviderAuthRuntime, "finalize" | "hasChildProxy" | "materializeChildProxy">;
  turn: {
    messageId: string;
    sessionId: string;
    taskId: string;
    personalAuthEligible: boolean;
    authSourceOverride?: "studio";
    managedCodexRoute: boolean;
    runtimeBackendKind: RuntimeBackendKind;
  };
  studioUsageCtx: UsageContext;
  /**
   * A child's proxy turn did not close cleanly: its account status was not
   * saved, or the sandbox's egress was not restored. The worker contains it
   * exactly as it does a root turn's (`applyProviderAuthFinalizationPatch`).
   */
  onFinalizationFailure(failure: { statusWriteFailed?: true; credentialReleaseFailed?: true }): void;
}

/**
 * Sub-agents (run_agent, Agent Fusion) run on the turn author's own custom
 * proxy for the child's provider when one is eligible, exactly as a root turn
 * of that provider would: a Codex child in a Claude chat uses the person's
 * Codex proxy, and its tokens are the person's, not Studio's. One instance per
 * turn: it remembers which child ran on which selection, so that child's usage
 * row is personal-funded and names that selection.
 */
export function createChildProxyAuth(input: ChildProxyAuthInput): ChildProxyAuth {
  const selections = new Map<string, { id: string; actorUserId: string }>();
  return {
    async hasProxy(provider, model) {
      if (provider !== "claude" && provider !== "codex") return false;
      return input.runtime.hasChildProxy({
        ...input.turn,
        provider,
        model: model ?? DEFAULT_MODEL_BY_PROVIDER[provider],
      });
    },
    async resolveAgentCallProviderAuth(request) {
      if (request.provider !== "claude" && request.provider !== "codex") return null;
      const child = await input.runtime.materializeChildProxy({
        ...input.turn,
        provider: request.provider,
        model: request.model ?? DEFAULT_MODEL_BY_PROVIDER[request.provider],
        sandbox: request.sandbox,
        abortController: request.abortController,
      });
      if (!child) return null;
      selections.set(request.occurrenceId, {
        id: child.selection.id,
        actorUserId: child.selection.actor_user_id_snapshot,
      });
      // What a custom proxy releases is its egress widening; the account status
      // write after it is bookkeeping, as it is for a root (`runtime.finalize`).
      // Tracking the restore lets a stop deadline that only caught the status
      // write stay a status-write failure instead of a containment.
      const proxied = child.active;
      const lease = proxied.source === "custom_proxy" ? proxied.egressLease : null;
      let released = lease === null;
      const active =
        proxied.source === "custom_proxy" && lease
          ? {
              ...proxied,
              egressLease: {
                async restore() {
                  await lease.restore();
                  released = true;
                },
              },
            }
          : child.active;
      // Containment is reported at most once per child: a finalize that keeps
      // running after `abandon()` must not report the same release again.
      let releaseReported = false;
      const reportReleaseFailed = (): void => {
        if (releaseReported) return;
        releaseReported = true;
        input.onFinalizationFailure({ credentialReleaseFailed: true });
      };
      return {
        providerAuth: child.active.providerAuth,
        async finalize(outcome) {
          const result = await input.runtime.finalize(active, outcome).catch(() => ({
            statusWriteFailed: true as const,
            ...(released ? {} : { credentialReleaseFailed: true as const }),
          }));
          if (result.statusWriteFailed) input.onFinalizationFailure({ statusWriteFailed: true });
          if (result.credentialReleaseFailed) reportReleaseFailed();
        },
        // Not known to be closed when the turn decides the sandbox's fate: contain it
        // as unreleased, unless its egress was already restored.
        abandon() {
          if (!released) reportReleaseFailed();
        },
      };
    },
    personalUsageContext(occurrenceId) {
      const selection = selections.get(occurrenceId);
      if (!selection) return null;
      return {
        ...input.studioUsageCtx,
        providerAuthSelectionId: selection.id,
        actorUserId: selection.actorUserId,
        authSource: "custom_proxy",
        fundingSource: "personal_subscription",
      };
    },
  };
}
