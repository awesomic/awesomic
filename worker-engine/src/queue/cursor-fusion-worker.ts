import type {
  AgentCallChildExecution,
  AgentCallChildProviderObservation,
  AgentCallChildUnreportedUsage,
  AgentCallChildUsage,
  AgentCallRouteRequest,
} from "@/agent/agent-call/runner.ts";
import { assertManagedCodexRuntime } from "@/agent/provider-auth/managed-codex-route.ts";
import { resolveCursorFirstExecutionRoute, resolveNativeMcpRequirements } from "@/agent/providers/cursor/routing.ts";
import type { AgentReasoningEffort } from "@/agent/providers/provider.ts";
import { DEFAULT_MODEL_BY_PROVIDER } from "@/agent/turn-start.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  type CostAggregator,
  estimateTurnTokenCostUsd,
  TokenUsagePersistenceError,
  type UsageContext,
} from "@/monitoring/cost-aggregator.ts";
import { getCursorMonthlySpend } from "@/monitoring/cursor/cap.ts";
import {
  isCursorExecutionSuppressed,
  isTurnIsolated,
  recordCursorChildExecutionObservation,
} from "@/monitoring/cursor/health.ts";
import { TURN_TOKEN_PRICING } from "@/monitoring/token-usage-attempt.ts";
import type { DurableSessionBudgetGuard } from "@/queue/session-cost-guard.ts";
import type { RUNTIME_PROVIDER_CLOUD_RUNNER, RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import {
  cursorMonthlyCapUsd,
  cursorProviderEnabled,
  cursorRouteInIsolatedRuntimes,
  cursorRoutingEnabled,
  loadConfigSafe,
} from "@/shared/config.ts";
import { formatErrorChain, type Logger } from "@/shared/logger.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";
import { type ChildProxyAuth, type ChildProxyAuthInput, createChildProxyAuth } from "./child-proxy-auth.ts";
import { type CursorTurnBudgetTracker, createCursorTurnBudgetTracker } from "./cursor-turn-budget.ts";
import { resolveFusionParserTokenAccounting } from "./root-parser-token-charging.ts";
import { recordUnreportedTurnUsageEstimate, reportsUsageOnlyAtTurnEnd } from "./unreported-turn-usage-estimate.ts";

export interface CreateCursorFusionWorkerHooksInput {
  sessionId: string;
  messageId: string;
  attemptIndex: number;
  taskProjectId: string | null;
  budgetGuard?: DurableSessionBudgetGuard;
  pool?: PgPool;
  abort(): void;
  signal: AbortSignal;
  onPaused(): void;
  rootBudgetPaused: boolean;
  prompt: string;
  imageModel?: string;
  hasVideoContext: boolean;
  hasImageAttachment: boolean;
  skillSlugs: string[];
  bindingLocked: boolean;
  /** Root turn's server-pinned Codex upstream choice, shared by every child. */
  managedCodexRoute?: boolean;
  runtimeBackendKind?: "host" | "vercel" | "digitalocean" | typeof RUNTIME_PROVIDER_CLOUD_RUNNER;
  reasoningEffort?: AgentReasoningEffort;
  /** Records a child's spend so far into the turn's spend total. */
  recordChildSpend(occurrenceId: string, provider: AgentProviderId, usd: number): void;
  /** A child's final usage row is saved, so the payer's balance read from the database includes it. */
  settleChildSpend?(occurrenceId: string): void;
  requestBudgetPauseIfNeeded(): void;
  costAggregator?: CostAggregator;
  sessionCostGuardEnabled: boolean;
  observeAdminCost(sessionId: string, cumulativeUsd: number): void;
  studioUsageCtx: UsageContext;
  /** A Claude or Codex child may run on the turn author's own proxy (`child-proxy-auth.ts`); null keeps every child Studio's. */
  childProxy?:
    | (Pick<ChildProxyAuthInput, "onFinalizationFailure"> & {
        /** Without `hasChildProxy`/`materializeChildProxy` every child stays Studio's. */
        runtime: Pick<ChildProxyAuthInput["runtime"], "finalize"> &
          Partial<Pick<ChildProxyAuthInput["runtime"], "hasChildProxy" | "materializeChildProxy">>;
        taskId: string;
        personalAuthEligible: boolean;
        authSourceOverride?: "studio";
        /** The root turn's runtime, where a child's proxy token would land. */
        runtimeBackendKind: RuntimeBackendKind;
      })
    | null;
  /** Provider whose Fusion children use the thin brokered core; null means every child is classic. */
  thinProviderId: AgentProviderId | null;
  log: Logger;
}

export interface CursorFusionWorkerHooks {
  childCursorTurnBudgets: Map<string, CursorTurnBudgetTracker>;
  onAgentCallUsageDelta(childUsage: AgentCallChildUsage): Promise<void>;
  onAgentCallUsage(childUsage: AgentCallChildUsage): Promise<void>;
  onAgentCallUnreportedUsage(child: AgentCallChildUnreportedUsage): Promise<void>;
  onAgentCallBeforeExecution(execution: AgentCallChildExecution): Promise<boolean>;
  onAgentCallProviderObservation(observation: AgentCallChildProviderObservation): Promise<void>;
  resolveAgentCallExecutionRoute(input: AgentCallRouteRequest): ReturnType<typeof resolveCursorFirstExecutionRoute>;
  resolveAgentCallProviderAuth?: ChildProxyAuth["resolveAgentCallProviderAuth"];
  agentCallHasOwnProxy?: ChildProxyAuth["hasProxy"];
}

/**
 * Keeps Fusion-child Cursor routing, occurrence claiming, and cost settlement
 * out of the queue's turn orchestration. Every callback shares the same
 * occurrence tracker, so a restarted child cannot replay billable work.
 */
export function createCursorFusionWorkerHooks(input: CreateCursorFusionWorkerHooksInput): CursorFusionWorkerHooks {
  const childCursorTurnBudgets = new Map<string, CursorTurnBudgetTracker>();
  const childRuntime = input.childProxy?.runtime;
  const childProxyAuth =
    input.childProxy && childRuntime?.hasChildProxy && childRuntime.materializeChildProxy
      ? createChildProxyAuth({
          runtime: {
            finalize: childRuntime.finalize,
            hasChildProxy: childRuntime.hasChildProxy,
            materializeChildProxy: childRuntime.materializeChildProxy,
          },
          turn: {
            messageId: input.messageId,
            sessionId: input.sessionId,
            taskId: input.childProxy.taskId,
            personalAuthEligible: input.childProxy.personalAuthEligible,
            ...(input.childProxy.authSourceOverride ? { authSourceOverride: input.childProxy.authSourceOverride } : {}),
            managedCodexRoute: input.managedCodexRoute === true,
            runtimeBackendKind: input.childProxy.runtimeBackendKind,
          },
          studioUsageCtx: input.studioUsageCtx,
          onFinalizationFailure: input.childProxy.onFinalizationFailure,
        })
      : null;

  const billingOccurrenceKey = (child: { billingOccurrenceKey?: string }): string => {
    if (!child.billingOccurrenceKey) {
      throw new Error("Fusion child is missing its server-owned billing occurrence key");
    }
    return child.billingOccurrenceKey;
  };

  const cursorChildTurnBudget = (billingKey: string): CursorTurnBudgetTracker => {
    let tracker = childCursorTurnBudgets.get(billingKey);
    if (!tracker) {
      tracker = createCursorTurnBudgetTracker({
        sessionId: input.sessionId,
        occurrenceId: billingKey,
        budgetGuard: input.budgetGuard,
        abort: input.abort,
        onPaused: input.onPaused,
      });
      childCursorTurnBudgets.set(billingKey, tracker);
    }
    return tracker;
  };

  return {
    childCursorTurnBudgets,
    ...(childProxyAuth
      ? {
          resolveAgentCallProviderAuth: childProxyAuth.resolveAgentCallProviderAuth,
          agentCallHasOwnProxy: childProxyAuth.hasProxy,
        }
      : {}),
    async onAgentCallUsageDelta(childUsage) {
      const estimatedUsd = estimateTurnTokenCostUsd(childUsage.model ?? childUsage.provider, {
        inputTokens: childUsage.inputTokens ?? 0,
        outputTokens: childUsage.outputTokens ?? 0,
        cacheCreationInputTokens: childUsage.cacheCreationInputTokens ?? 0,
        cacheReadInputTokens: childUsage.cacheReadInputTokens ?? 0,
      });
      // The person's own proxy pays a child that runs on it, as it pays a root turn: Studio spends nothing.
      const personal = childProxyAuth?.personalUsageContext(childUsage.occurrenceId) ?? null;
      input.recordChildSpend(childUsage.occurrenceId, childUsage.provider, personal ? 0 : estimatedUsd);
      input.requestBudgetPauseIfNeeded();

      if (childUsage.provider === "cursor") {
        await cursorChildTurnBudget(billingOccurrenceKey(childUsage)).checkpoint(estimatedUsd, input.signal);
      }
      if (input.sessionCostGuardEnabled && input.costAggregator) {
        input.observeAdminCost(input.sessionId, input.costAggregator.getSessionCostUsd(input.sessionId) + estimatedUsd);
      }
    },
    async onAgentCallUsage(childUsage) {
      const tableEstimateUsd = estimateTurnTokenCostUsd(childUsage.model ?? childUsage.provider, {
        inputTokens: childUsage.inputTokens ?? 0,
        outputTokens: childUsage.outputTokens ?? 0,
        cacheCreationInputTokens: childUsage.cacheCreationInputTokens ?? 0,
        cacheReadInputTokens: childUsage.cacheReadInputTokens ?? 0,
      });
      // A Cursor child is billed at the table price of its tokens, never at a
      // provider dollar figure, so its checkpointed estimate and its usage row
      // below are the same number.
      const settledUsd = childUsage.provider === "cursor" ? tableEstimateUsd : (childUsage.costUsd ?? tableEstimateUsd);
      const personalUsageCtx = childProxyAuth?.personalUsageContext(childUsage.occurrenceId) ?? null;
      input.recordChildSpend(childUsage.occurrenceId, childUsage.provider, personalUsageCtx ? 0 : settledUsd);

      if (childUsage.provider === "cursor") {
        // Durable before the row: a crash between the two leaves the estimate
        // counted by the session budget instead of losing the spend entirely.
        const tracker = cursorChildTurnBudget(billingOccurrenceKey(childUsage));
        await tracker.checkpoint(settledUsd, input.signal);
        if (!tracker.writeInFlight) await tracker.flush();
      }

      const aggregator = input.costAggregator;
      const parserAccounting = resolveFusionParserTokenAccounting({
        provider: childUsage.provider,
        thinProvider: input.thinProviderId,
        fundingSource: personalUsageCtx ? "personal_subscription" : "studio",
        providerCostUsd: childUsage.costUsd,
      });
      if (aggregator) {
        const occurrenceKey = billingOccurrenceKey(childUsage);
        try {
          await aggregator.recordTokenUsageAttempt(
            input.sessionId,
            childUsage.model ?? childUsage.provider,
            childUsage.inputTokens ?? 0,
            childUsage.outputTokens ?? 0,
            personalUsageCtx ?? input.studioUsageCtx,
            childUsage.cacheCreationInputTokens ?? 0,
            childUsage.cacheReadInputTokens ?? 0,
            parserAccounting.costUsd,
            undefined,
            {
              messageId: input.messageId,
              attemptIndex: input.attemptIndex,
              occurrenceKey,
              pricing: TURN_TOKEN_PRICING,
            },
          );
          // Settled only when the saved row carries the child's cost. A thin,
          // broker-billed child's row is $0: the reconciler bills it after its
          // grace, so until then the payer's balance read from the database does
          // not include it and it keeps drawing on that balance (its events and
          // the broker's rows, each dollar once).
          if (parserAccounting.costUsd !== 0) input.settleChildSpend?.(childUsage.occurrenceId);
        } catch (error) {
          input.log.error("fusion child usage record failed", {
            session_id: input.sessionId,
            error: formatErrorChain(error),
          });
          if (error instanceof TokenUsagePersistenceError) throw error;
        }
      }

      input.requestBudgetPauseIfNeeded();
      if (input.sessionCostGuardEnabled && aggregator) {
        input.observeAdminCost(input.sessionId, aggregator.getSessionCostUsd(input.sessionId));
      }
    },
    // A child on a provider that reports only at turn end (Cursor) that ended
    // first — stopped, paused or crashed — gets one $0 estimate row under its
    // own billing key, from its own transcript. Not spend: neither the turn's
    // spend meter nor the session budget is told of it, as for a stopped root.
    async onAgentCallUnreportedUsage(child) {
      const aggregator = input.costAggregator;
      if (!aggregator || !reportsUsageOnlyAtTurnEnd(child.provider)) return;
      await recordUnreportedTurnUsageEstimate({
        transcript: async () => child.transcript,
        costAggregator: aggregator,
        sessionId: input.sessionId,
        turnId: input.messageId,
        attemptIndex: input.attemptIndex,
        occurrenceKey: billingOccurrenceKey(child),
        model: child.model ?? child.provider,
        usageContext: input.studioUsageCtx,
        log: input.log,
      });
    },
    async onAgentCallBeforeExecution(execution) {
      return (
        execution.provider !== "cursor" ||
        (await cursorChildTurnBudget(billingOccurrenceKey(execution)).claimOccurrence())
      );
    },
    async onAgentCallProviderObservation(observation) {
      if (observation.provider !== "cursor" || !input.pool) return;
      await recordCursorChildExecutionObservation(input.pool, {
        sessionId: input.sessionId,
        occurrenceId: observation.occurrenceId,
        operationalFailureKind: observation.operationalFailureKind,
      });
    },
    async resolveAgentCallExecutionRoute(requested) {
      const managedCodexRoute = input.managedCodexRoute === true && requested.requestedProvider === "codex";
      assertManagedCodexRuntime({
        managedCodexRoute,
        provider: requested.requestedProvider,
        runtimeBackendKind: input.runtimeBackendKind ?? "host",
        model: requested.requestedModel ?? DEFAULT_MODEL_BY_PROVIDER[requested.requestedProvider],
      });
      const routingEnabled = cursorRoutingEnabled();
      const cursorEnabled = cursorProviderEnabled();
      const cursorCandidate = !managedCodexRoute && routingEnabled && cursorEnabled;
      const isolated =
        cursorCandidate && !cursorRouteInIsolatedRuntimes() && input.pool
          ? await isTurnIsolated(input.pool, {
              projectId: input.taskProjectId,
              useVercelSandbox: loadConfigSafe().useVercelSandbox === true,
            })
          : false;
      const cursorSuppressed =
        cursorCandidate && input.pool ? isolated || (await isCursorExecutionSuppressed(input.pool)) : isolated;
      const cursorSpend =
        cursorCandidate && !cursorSuppressed && input.pool
          ? await getCursorMonthlySpend(input.pool, cursorMonthlyCapUsd())
          : null;

      // A child the person's own proxy will run keeps its provider, as a root turn
      // with a personal connection does: Cursor never takes it over on Studio's money.
      const ownConnection =
        cursorCandidate && !cursorSuppressed && !input.bindingLocked && !requested.exactProvider && childProxyAuth
          ? await childProxyAuth.hasProxy(requested.requestedProvider, requested.requestedModel)
          : false;
      const nativeMcpRequirements = resolveNativeMcpRequirements({
        imageModel: input.imageModel,
        hasVideoContext: input.hasVideoContext,
        hasImageAttachment: input.hasImageAttachment,
        skillSlugs: input.skillSlugs,
      });
      return resolveCursorFirstExecutionRoute({
        requestedProvider: requested.requestedProvider,
        requestedModel: requested.requestedModel ?? DEFAULT_MODEL_BY_PROVIDER[requested.requestedProvider] ?? "",
        reasoningEffort: requested.reasoningEffort ?? input.reasoningEffort,
        defaultModelForProvider: (providerId) => DEFAULT_MODEL_BY_PROVIDER[providerId],
        routingEnabled,
        cursorEnabled,
        cursorBudgetExceeded: input.rootBudgetPaused || (cursorSpend?.exceeded ?? false),
        ...nativeMcpRequirements,
        // A `run_agent` call named its provider; it runs that one, never a substitute.
        bindingLocked: input.bindingLocked || managedCodexRoute || requested.exactProvider === true,
        personalSubscriptionActive: ownConnection,
        cursorSuppressed,
      });
    },
  };
}
