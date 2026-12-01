/**
 * Per-turn usage delta for providers whose terminal usage is CUMULATIVE.
 *
 * Codex reports the running total for the whole `provider_session_id` thread on
 * every `turn.completed` (verified on prod 2026-06-13: ~5x over-count when summed).
 *
 * Claude's result `modelUsage` and `total_cost_usd` are the running total for the
 * query, and a `--resume`d session restores the total its transcript saved, so the
 * first result of every resumed turn already carries all earlier turns (SDK
 * `SDKResultSuccess.modelUsage` docs; reproduced with CLI 2.1.296, and on prod
 * 2026-10-08 a 17-second reply was recorded as $18.96).
 *
 * Recording either running total per turn and SUMming it in admin/billing
 * over-counts, so the worker records current cumulative − the prior turn's
 * cumulative. It resets to the full current usage (prior treated as zero) when the
 * provider session changed or the counter dropped (thread restart, or a resume
 * from an older transcript), so a delta is never negative and a fresh session
 * bills in full.
 */

import type { AgentProviderId } from "@/shared/types/events.ts";

/**
 * Providers whose terminal usage is a running total. Every other provider is
 * recorded as reported: OpenCode sums its own per-step usage into one turn
 * total, and Cursor reports one per-turn token snapshot on its terminal record.
 */
const CUMULATIVE_USAGE_PROVIDERS: ReadonlySet<AgentProviderId> = new Set(["codex", "claude"]);

export function reportsCumulativeUsage(provider: AgentProviderId): boolean {
  return CUMULATIVE_USAGE_PROVIDERS.has(provider);
}

/**
 * Persisted snapshot of the last cumulative usage seen for a provider session.
 * A `type` (not `interface`) so it satisfies the store's `Record<string, unknown>`
 * JSONB-persist parameter without an explicit cast.
 */
export type ProviderUsageCumulative = {
  providerSessionId: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  costUsd?: number;
};

export interface ProviderUsageDelta {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  /** Undefined when no trustworthy per-turn cost exists; the aggregator reprices the tokens. */
  costUsd: number | undefined;
}

/** A turn's CUMULATIVE usage as resolved by the loop (cache already split). */
export interface ProviderCumulativeInput {
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
  costUsd?: number;
}

function nonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function optionalCost(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Parse a JSONB-sourced prior cumulative; anything malformed becomes "no prior". */
function parsePrior(raw: unknown): ProviderUsageCumulative | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const costUsd = optionalCost(o.costUsd);
  return {
    providerSessionId: typeof o.providerSessionId === "string" ? o.providerSessionId : null,
    inputTokens: nonNegative(o.inputTokens),
    outputTokens: nonNegative(o.outputTokens),
    cacheCreationInputTokens: nonNegative(o.cacheCreationInputTokens),
    cacheReadInputTokens: nonNegative(o.cacheReadInputTokens),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

/**
 * Convert a turn's cumulative usage into the per-turn delta to record, plus the
 * new cumulative snapshot to persist for the next turn.
 */
export function cumulativeTurnDelta(
  priorRaw: unknown,
  current: ProviderCumulativeInput,
  providerSessionId: string | null,
): { delta: ProviderUsageDelta; next: ProviderUsageCumulative } {
  const currentCost = optionalCost(current.costUsd);
  const next: ProviderUsageCumulative = {
    providerSessionId,
    inputTokens: nonNegative(current.inputTokens),
    outputTokens: nonNegative(current.outputTokens),
    cacheCreationInputTokens: nonNegative(current.cacheCreationInputTokens),
    cacheReadInputTokens: nonNegative(current.cacheReadInputTokens),
    ...(currentCost !== undefined ? { costUsd: currentCost } : {}),
  };

  const prior = parsePrior(priorRaw);
  // Same session only when the id matches AND the cumulative didn't go backwards
  // (input_tokens is the strictly-monotonic anchor; a drop ⇒ restart/compaction).
  const sameSession =
    prior !== null && prior.providerSessionId === providerSessionId && next.inputTokens >= prior.inputTokens;
  if (!sameSession) {
    return {
      delta: {
        inputTokens: next.inputTokens,
        outputTokens: next.outputTokens,
        cacheCreationInputTokens: next.cacheCreationInputTokens,
        cacheReadInputTokens: next.cacheReadInputTokens,
        costUsd: currentCost,
      },
      next,
    };
  }

  // A cost delta needs both running totals; otherwise the tokens are repriced.
  const costUsd =
    currentCost !== undefined && prior.costUsd !== undefined && currentCost >= prior.costUsd
      ? currentCost - prior.costUsd
      : undefined;
  return {
    delta: {
      inputTokens: Math.max(0, next.inputTokens - prior.inputTokens),
      outputTokens: Math.max(0, next.outputTokens - prior.outputTokens),
      cacheCreationInputTokens: Math.max(0, next.cacheCreationInputTokens - prior.cacheCreationInputTokens),
      cacheReadInputTokens: Math.max(0, next.cacheReadInputTokens - prior.cacheReadInputTokens),
      costUsd,
    },
    next,
  };
}
