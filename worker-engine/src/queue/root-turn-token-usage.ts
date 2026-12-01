/**
 * The root agent's token usage row for one settled turn.
 *
 * Owns the three outcomes of a turn's usage: the provider reported it (one
 * idempotent parser row, per-turn delta for running-total providers), the
 * provider reports only at turn end and the turn ended first (one $0 estimate
 * row, unreported-turn-usage-estimate.ts), or nothing to write beyond the
 * provider's resume baseline.
 */

import type { CumulativeUsageParts } from "@/agent/loop.ts";
import { cumulativeTurnDelta, reportsCumulativeUsage } from "@/agent/providers/cumulative-usage-delta.ts";
import type { TokenUsage } from "@/agent/providers/normalized-event.ts";
import type { AgentSession, AgentSessionStore } from "@/agent/session.ts";
import type { PgPool } from "@/db/pool.ts";
import type { CostAggregator, UsageContext } from "@/monitoring/cost-aggregator.ts";
import { ROOT_TOKEN_USAGE_OCCURRENCE_KEY, TURN_TOKEN_PRICING } from "@/monitoring/token-usage-attempt.ts";
import type { Logger } from "@/shared/logger.ts";
import { claudeTurnUsage } from "./agent-turn-usage.ts";
import { resolveRootParserTokenAccounting } from "./root-parser-token-charging.ts";
import type { EffectiveAgentCore } from "./thin-turn-routing.ts";
import {
  loadTurnTranscriptSizes,
  recordUnreportedTurnUsageEstimate,
  reportsUsageOnlyAtTurnEnd,
} from "./unreported-turn-usage-estimate.ts";

type TurnUsage = TokenUsage & { model: string; costUsd?: number };

/** Returns the turn's billable usage (null when the provider reported none). */
export async function recordRootTurnTokenUsage(input: {
  session: Pick<AgentSession, "provider" | "provider_session_id" | "codex_usage_cumulative">;
  sessionId: string;
  turnId: string;
  attemptIndex: number;
  usage: (TurnUsage & CumulativeUsageParts) | null;
  providerSessionId: string | null;
  providerContinuityReset: boolean;
  /** The model the provider run started with; null when no provider run started. */
  providerModel: string | null;
  effectiveCore: EffectiveAgentCore;
  usageContext: UsageContext;
  costAggregator: CostAggregator | undefined;
  store: Pick<AgentSessionStore, "updateCodexUsageCumulative">;
  pool: Pick<PgPool, "query"> | undefined;
  log: Pick<Logger, "info" | "warn" | "error">;
}): Promise<TurnUsage | null> {
  const { session, sessionId, usage } = input;
  const { providerTotal, streamUsage, ...turnUsage } = usage ?? {};
  let billableUsage = usage ? (turnUsage as TurnUsage) : null;
  let nextUsageCumulative: Record<string, unknown> | null = null;
  if (billableUsage && reportsCumulativeUsage(session.provider)) {
    const priorCumulative = input.providerContinuityReset ? null : session.codex_usage_cumulative;
    const cumulativeSessionId = input.providerSessionId ?? session.provider_session_id ?? null;
    if (session.provider !== "claude") {
      const { delta, next } = cumulativeTurnDelta(priorCumulative, billableUsage, cumulativeSessionId);
      billableUsage = { ...billableUsage, ...delta };
      nextUsageCumulative = next;
    } else if (providerTotal) {
      // Claude's result is the baseline exactly as reported, so the next result
      // diffs against Claude's own counter. The bill is the larger of that diff
      // and this turn's own stream count, field by field, so a result that
      // under-reports a turn cannot under-bill it.
      const { delta, next } = cumulativeTurnDelta(priorCumulative, providerTotal, cumulativeSessionId);
      nextUsageCumulative = next;
      billableUsage = { ...billableUsage, ...claudeTurnUsage(delta, streamUsage) };
    }
    // A Claude turn that ended (error or Stop) before its result has only its own
    // stream deltas, not the running total: diffing them against the stored total
    // would re-bill the whole history next turn or under-bill this one. It is
    // recorded as-is and the stored total stays the baseline.
  }
  // Every provider's turn retains parser token counters. Studio-funded thin
  // rows carry an explicit $0 parser cost because their bill is
  // single-sourced from the broker observation; classic and personal-direct
  // rows retain provider cost attribution. A Cursor row is priced from the
  // pricing table, which is exactly the spend estimate checkpointed during the
  // turn (root-parser-token-charging.ts); once it exists the session budget stops
  // counting that occurrence's estimate (session-cost-guard.ts). A Cursor
  // occurrence is claimed once, so a queue retry never reaches this write.
  const rootParserAccounting = billableUsage
    ? resolveRootParserTokenAccounting({
        provider: session.provider,
        effectiveCore: input.effectiveCore,
        fundingSource: input.usageContext.fundingSource ?? "studio",
        providerCostUsd: billableUsage.costUsd,
      })
    : null;
  if (billableUsage && input.costAggregator && rootParserAccounting) {
    // Codex and Claude report CUMULATIVE session usage on every turn; record
    // the per-turn DELTA so admin/billing don't sum running totals
    // (providers/cumulative-usage-delta.ts).
    // Persist per-turn cost into usage_records for billing + admin/usage.
    // SDK's total_cost_usd is authoritative; local rate-table is the fallback.
    // sessionId in the context flags the v2 path — usage_records.session_id
    // gets written instead of run_id (migration 097). The cumulative usage
    // snapshot is persisted atomically with the idempotent usage row. The
    // message + queue-attempt tuple makes a worker redelivery a no-op while
    // allowing a genuine queue retry to record its own provider usage.
    try {
      await input.costAggregator.recordTokenUsageAttempt(
        sessionId,
        billableUsage.model,
        billableUsage.inputTokens ?? 0,
        billableUsage.outputTokens ?? 0,
        input.usageContext,
        billableUsage.cacheCreationInputTokens ?? 0,
        billableUsage.cacheReadInputTokens ?? 0,
        rootParserAccounting.costUsd,
        billableUsage,
        {
          messageId: input.turnId,
          attemptIndex: input.attemptIndex,
          occurrenceKey: ROOT_TOKEN_USAGE_OCCURRENCE_KEY,
          codexUsageCumulative: nextUsageCumulative,
          pricing: TURN_TOKEN_PRICING,
        },
      );
    } catch (err) {
      input.log.error("cost-aggregator record / codex cumulative persist failed", {
        session_id: sessionId,
        error: String(err),
      });
      throw err;
    }
  } else if (nextUsageCumulative) {
    // Keep the provider's resume baseline even when no parser row can be
    // written (a missing cost aggregator). When a parser row exists,
    // insertTokenAttempt keeps the row and cumulative snapshot atomic instead.
    await input.store.updateCodexUsageCumulative(sessionId, nextUsageCumulative);
  } else if (
    !usage &&
    reportsUsageOnlyAtTurnEnd(session.provider) &&
    input.providerModel &&
    input.costAggregator &&
    input.pool
  ) {
    const pool = input.pool;
    await recordUnreportedTurnUsageEstimate({
      transcript: () => loadTurnTranscriptSizes(pool, sessionId, input.turnId),
      costAggregator: input.costAggregator,
      sessionId,
      turnId: input.turnId,
      attemptIndex: input.attemptIndex,
      occurrenceKey: ROOT_TOKEN_USAGE_OCCURRENCE_KEY,
      model: input.providerModel,
      usageContext: input.usageContext,
      log: input.log,
    });
  }
  return billableUsage;
}
