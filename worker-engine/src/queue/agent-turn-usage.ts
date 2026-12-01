import type { ProviderUsageDelta } from "@/agent/providers/cumulative-usage-delta.ts";
import type { TokenUsage } from "@/agent/providers/normalized-event.ts";

export interface AgentTurnUsageSnapshot {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

export function mergeTurnUsageSnapshots(
  previous: AgentTurnUsageSnapshot | null | undefined,
  current: AgentTurnUsageSnapshot | null | undefined,
): AgentTurnUsageSnapshot | null {
  if (!previous && !current) return null;
  return {
    ...(current?.model || previous?.model ? { model: current?.model ?? previous?.model } : {}),
    ...sumUsageMetric("inputTokens", previous, current),
    ...sumUsageMetric("outputTokens", previous, current),
    ...sumUsageMetric("costUsd", previous, current),
  };
}

function sumUsageMetric(
  key: "inputTokens" | "outputTokens" | "costUsd",
  previous: AgentTurnUsageSnapshot | null | undefined,
  current: AgentTurnUsageSnapshot | null | undefined,
): Partial<AgentTurnUsageSnapshot> {
  const values = [previous?.[key], current?.[key]].filter(
    (value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0,
  );
  return values.length > 0 ? { [key]: values.reduce((sum, value) => sum + value, 0) } : {};
}

/**
 * A resumed Claude turn's billable usage: per field, the larger of the running-total
 * diff and the turn's own stream count. The diff's cost is kept only when no stream
 * count exceeded it; otherwise the aggregator reprices the tokens.
 */
export function claudeTurnUsage(delta: ProviderUsageDelta, stream: TokenUsage | undefined): ProviderUsageDelta {
  if (!stream) return delta;
  const merged = {
    inputTokens: Math.max(delta.inputTokens, stream.inputTokens ?? 0),
    outputTokens: Math.max(delta.outputTokens, stream.outputTokens ?? 0),
    cacheCreationInputTokens: Math.max(delta.cacheCreationInputTokens, stream.cacheCreationInputTokens ?? 0),
    cacheReadInputTokens: Math.max(delta.cacheReadInputTokens, stream.cacheReadInputTokens ?? 0),
  };
  const streamExceeded =
    merged.inputTokens > delta.inputTokens ||
    merged.outputTokens > delta.outputTokens ||
    merged.cacheCreationInputTokens > delta.cacheCreationInputTokens ||
    merged.cacheReadInputTokens > delta.cacheReadInputTokens;
  return { ...merged, costUsd: streamExceeded ? undefined : delta.costUsd };
}
