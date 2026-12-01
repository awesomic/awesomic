import type { TokenUsage } from "./providers/normalized-event.ts";

export type ResolvedUsage = TokenUsage & { costUsd?: number };

export interface UsageAccumulator {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  reasoningTokens: number;
  sawCacheReadInputTokens: boolean;
  sawCacheCreationInputTokens: boolean;
  sawReasoningTokens: boolean;
  sawUsageDelta: boolean;
  everyAcceptedDeltaHasCost: boolean;
  totalDeltaCostUsd: number;
  lastUsageDeltaKey: string | null;
}

export interface UsageAccumulatorOptions {
  /** Preserve zero-valued optional token fields after a usage delta. */
  includeZeroFields?: boolean;
  /** Treat a terminal reasoning-token undercount as an incomplete terminal total. */
  compareReasoningTokens?: boolean;
}

export function createUsageAccumulator(): UsageAccumulator {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    reasoningTokens: 0,
    sawCacheReadInputTokens: false,
    sawCacheCreationInputTokens: false,
    sawReasoningTokens: false,
    sawUsageDelta: false,
    everyAcceptedDeltaHasCost: true,
    totalDeltaCostUsd: 0,
    lastUsageDeltaKey: null,
  };
}

/**
 * Adds one per-inference usage event and collapses only an immediately repeated
 * event. `dedupeId` lets providers with a stable step id avoid relying solely
 * on token counts; legacy SDK streams keep the existing token fingerprint.
 */
export function appendUsageDelta(
  accumulator: UsageAccumulator,
  usage: TokenUsage,
  costUsd?: number,
  dedupeId?: string,
): { accepted: boolean; usage: ResolvedUsage } {
  const key = dedupeId ?? usageDeltaKey(usage, costUsd);
  if (key === accumulator.lastUsageDeltaKey) {
    return { accepted: false, usage: snapshotUsage(accumulator) };
  }
  accumulator.lastUsageDeltaKey = key;
  accumulator.sawUsageDelta = true;
  accumulator.inputTokens += usage.inputTokens ?? 0;
  accumulator.outputTokens += usage.outputTokens ?? 0;
  accumulator.cacheReadInputTokens += usage.cacheReadInputTokens ?? 0;
  accumulator.cacheCreationInputTokens += usage.cacheCreationInputTokens ?? 0;
  accumulator.reasoningTokens += usage.reasoningTokens ?? 0;
  accumulator.sawCacheReadInputTokens ||= usage.cacheReadInputTokens !== undefined;
  accumulator.sawCacheCreationInputTokens ||= usage.cacheCreationInputTokens !== undefined;
  accumulator.sawReasoningTokens ||= usage.reasoningTokens !== undefined;

  if (isNonNegativeFinite(costUsd)) {
    accumulator.totalDeltaCostUsd += costUsd;
  } else {
    accumulator.everyAcceptedDeltaHasCost = false;
  }
  return { accepted: true, usage: snapshotUsage(accumulator) };
}

/** Returns a running token snapshot suitable for cost-guard observation. */
export function snapshotUsage(accumulator: UsageAccumulator, options: UsageAccumulatorOptions = {}): ResolvedUsage {
  const includeZeroFields = options.includeZeroFields ?? true;
  return {
    inputTokens: accumulator.inputTokens,
    outputTokens: accumulator.outputTokens,
    ...(includeZeroFields || accumulator.sawCacheReadInputTokens
      ? { cacheReadInputTokens: accumulator.cacheReadInputTokens }
      : {}),
    ...(includeZeroFields || accumulator.sawCacheCreationInputTokens
      ? { cacheCreationInputTokens: accumulator.cacheCreationInputTokens }
      : {}),
    ...(includeZeroFields || accumulator.sawReasoningTokens ? { reasoningTokens: accumulator.reasoningTokens } : {}),
  };
}

/**
 * Merges per-inference deltas with a terminal provider result. Terminal cost is
 * trusted only when the terminal token totals cover the summed deltas; otherwise
 * a complete set of provider-reported delta costs wins. Partial delta costs are
 * deliberately dropped so the caller falls back to its deterministic rate table.
 */
export function resolveUsage(
  accumulator: UsageAccumulator,
  terminalUsage?: TokenUsage,
  terminalCostUsd?: number,
  options: UsageAccumulatorOptions = {},
): ResolvedUsage {
  if (!accumulator.sawUsageDelta) {
    return {
      ...(terminalUsage?.inputTokens !== undefined ? { inputTokens: terminalUsage.inputTokens } : {}),
      ...(terminalUsage?.outputTokens !== undefined ? { outputTokens: terminalUsage.outputTokens } : {}),
      ...(terminalUsage?.cacheReadInputTokens !== undefined
        ? { cacheReadInputTokens: terminalUsage.cacheReadInputTokens }
        : {}),
      ...(terminalUsage?.cacheCreationInputTokens !== undefined
        ? { cacheCreationInputTokens: terminalUsage.cacheCreationInputTokens }
        : {}),
      ...(terminalUsage?.reasoningTokens !== undefined ? { reasoningTokens: terminalUsage.reasoningTokens } : {}),
      ...(isNonNegativeFinite(terminalCostUsd) ? { costUsd: terminalCostUsd } : {}),
    };
  }

  const merged = {
    inputTokens: Math.max(accumulator.inputTokens, terminalUsage?.inputTokens ?? 0),
    outputTokens: Math.max(accumulator.outputTokens, terminalUsage?.outputTokens ?? 0),
    cacheReadInputTokens: Math.max(accumulator.cacheReadInputTokens, terminalUsage?.cacheReadInputTokens ?? 0),
    cacheCreationInputTokens: Math.max(
      accumulator.cacheCreationInputTokens,
      terminalUsage?.cacheCreationInputTokens ?? 0,
    ),
    reasoningTokens: Math.max(accumulator.reasoningTokens, terminalUsage?.reasoningTokens ?? 0),
  };
  const deltasExceededTerminal =
    merged.inputTokens > (terminalUsage?.inputTokens ?? 0) ||
    merged.outputTokens > (terminalUsage?.outputTokens ?? 0) ||
    merged.cacheReadInputTokens > (terminalUsage?.cacheReadInputTokens ?? 0) ||
    merged.cacheCreationInputTokens > (terminalUsage?.cacheCreationInputTokens ?? 0) ||
    (options.compareReasoningTokens === true && merged.reasoningTokens > (terminalUsage?.reasoningTokens ?? 0));
  const includeZeroFields = options.includeZeroFields ?? true;
  const costUsd =
    !deltasExceededTerminal && isNonNegativeFinite(terminalCostUsd)
      ? terminalCostUsd
      : accumulator.everyAcceptedDeltaHasCost
        ? accumulator.totalDeltaCostUsd
        : undefined;

  return {
    inputTokens: merged.inputTokens,
    outputTokens: merged.outputTokens,
    ...(includeZeroFields || accumulator.sawCacheReadInputTokens || terminalUsage?.cacheReadInputTokens !== undefined
      ? { cacheReadInputTokens: merged.cacheReadInputTokens }
      : {}),
    ...(includeZeroFields ||
    accumulator.sawCacheCreationInputTokens ||
    terminalUsage?.cacheCreationInputTokens !== undefined
      ? { cacheCreationInputTokens: merged.cacheCreationInputTokens }
      : {}),
    ...(includeZeroFields || accumulator.sawReasoningTokens || terminalUsage?.reasoningTokens !== undefined
      ? { reasoningTokens: merged.reasoningTokens }
      : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

function usageDeltaKey(usage: TokenUsage, costUsd: number | undefined): string {
  return `${usage.inputTokens ?? 0}:${usage.outputTokens ?? 0}:${usage.cacheReadInputTokens ?? 0}:${usage.cacheCreationInputTokens ?? 0}:${usage.reasoningTokens ?? 0}:${costUsd ?? "missing"}`;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
