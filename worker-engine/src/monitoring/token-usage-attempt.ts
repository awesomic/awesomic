export const TOKEN_USAGE_MESSAGE_ID_FIELD = "message_id";
export const TOKEN_USAGE_ATTEMPT_INDEX_FIELD = "attempt_index";
export const TOKEN_USAGE_OCCURRENCE_KEY_FIELD = "occurrence_key";
export const ROOT_TOKEN_USAGE_OCCURRENCE_KEY = "root";
export const INSTANT_READ_TOKEN_USAGE_OCCURRENCE_KEY = "instant_read";

/** `usage_records.raw_usage_json` field that marks a row's token counts as Studio's estimate. */
export const TOKEN_USAGE_ESTIMATE_FIELD = "usage_estimate";
/**
 * Why a row's tokens are an estimate. The one value: the provider reported no
 * usage for the turn (queue/unreported-turn-usage-estimate.ts).
 */
export const UNREPORTED_TURN_USAGE_ESTIMATE = "unreported_turn";
export type TokenUsageEstimateReason = typeof UNREPORTED_TURN_USAGE_ESTIMATE;

/**
 * What a token row's counts cover, which decides its pricing
 * (cost-aggregator.ts `calculateTokenCost`): one model request keeps the
 * vendors' per-request long-context surcharges; a turn or child-run total,
 * the sum of many requests, bills at base rates.
 */
export const REQUEST_TOKEN_PRICING = "request";
export const TURN_TOKEN_PRICING = "turn";
export type TokenPricingGranularity = typeof REQUEST_TOKEN_PRICING | typeof TURN_TOKEN_PRICING;

export interface TokenUsageAttempt {
  messageId: string;
  attemptIndex: number;
  occurrenceKey: string;
  /** Whether the token counts are one request or a turn total; prices a row with no provider cost. */
  pricing: TokenPricingGranularity;
  codexUsageCumulative?: Record<string, unknown> | null;
  /**
   * Set when Studio estimated the token counts. The row is recorded at $0
   * (`local_estimate`): an estimate is evidence, never a charge.
   */
  usageEstimate?: TokenUsageEstimateReason;
}

/** Convert the queue's zero-based prior-delivery count into a stable one-based billing attempt. */
export function tokenUsageAttemptIndex(queueAttempts: number | undefined): number {
  const priorDeliveries = queueAttempts ?? 0;
  if (!Number.isSafeInteger(priorDeliveries) || priorDeliveries < 0) {
    throw new Error(`Invalid queue attempt count: ${String(queueAttempts)}`);
  }
  return priorDeliveries + 1;
}

/** Provider usage plus the server-owned tuple enforced by the token unique index. */
export function withTokenUsageAttemptMetadata(
  rawUsageJson: unknown,
  attempt: Pick<TokenUsageAttempt, "messageId" | "attemptIndex" | "occurrenceKey">,
): Record<string, unknown> {
  if (
    !attempt.messageId ||
    !Number.isSafeInteger(attempt.attemptIndex) ||
    attempt.attemptIndex < 1 ||
    !attempt.occurrenceKey
  ) {
    throw new Error("Token usage attempt requires message, attempt, and occurrence identity");
  }
  const raw = rawUsageJson && typeof rawUsageJson === "object" && !Array.isArray(rawUsageJson) ? rawUsageJson : {};
  return {
    ...raw,
    [TOKEN_USAGE_MESSAGE_ID_FIELD]: attempt.messageId,
    [TOKEN_USAGE_ATTEMPT_INDEX_FIELD]: attempt.attemptIndex,
    [TOKEN_USAGE_OCCURRENCE_KEY_FIELD]: attempt.occurrenceKey,
  };
}

/** Mark estimated token counts on the row's raw usage, server-side, whatever the caller passed. */
export function withTokenUsageEstimate(
  rawUsageJson: unknown,
  reason: TokenUsageEstimateReason,
): Record<string, unknown> {
  const raw = rawUsageJson && typeof rawUsageJson === "object" && !Array.isArray(rawUsageJson) ? rawUsageJson : {};
  return { ...raw, [TOKEN_USAGE_ESTIMATE_FIELD]: reason };
}

export function fusionTokenUsageOccurrenceKey(messageId: string, tagIndex: number, tag: string): string {
  if (!messageId || !Number.isSafeInteger(tagIndex) || tagIndex < 0 || !tag) {
    throw new Error("Fusion token usage requires durable message and tag-position identity");
  }
  return `fusion:${messageId}:tag:${tagIndex}:${tag}`;
}

/** One `run_agent` sub-agent: unique per call, so two calls in one turn never share a usage row. */
export function runAgentTokenUsageOccurrenceKey(messageId: string, occurrenceId: string): string {
  if (!messageId || !occurrenceId) {
    throw new Error("run_agent token usage requires durable message and call identity");
  }
  return `run_agent:${messageId}:${occurrenceId}`;
}
