import type { EffectiveAgentCore } from "./thin-turn-routing.ts";

type RootParserFundingSource = "personal_subscription" | "studio";

/**
 * Every provider's turn writes a parser row; this decides only its cost.
 * `undefined` makes the writer price the tokens from the pricing table.
 */
export type ParserTokenAccountingDecision = { costUsd: number | undefined };

/**
 * Resolve the root parser row separately from who bills its cost.
 *
 * Studio-funded thin calls are broker-billed, but their parser token counters
 * still belong in usage_records for compaction and per-turn reporting. Writing
 * them at explicit $0 preserves that evidence without double-billing.
 *
 * Cursor turns are billed like every other turn. Nothing on the sandbox broker
 * observes Cursor traffic, and Cursor's own dollar figures are never trusted
 * (cursor/event-mapper.ts), so the row carries no provider cost: the writer
 * prices its tokens from the pricing table — the same math that produced the
 * turn's live spend estimate. The Admin-API ledger (cursor_usage_events) stays
 * Studio's vendor-cost record, not customer billing.
 */
export function resolveRootParserTokenAccounting(input: {
  provider: string;
  effectiveCore: EffectiveAgentCore;
  fundingSource: RootParserFundingSource;
  providerCostUsd: number | undefined;
}): ParserTokenAccountingDecision {
  if (input.provider === "cursor") return { costUsd: undefined };
  if (input.effectiveCore === "thin" && input.fundingSource === "studio") {
    return { costUsd: 0 };
  }
  return { costUsd: input.providerCostUsd };
}

/**
 * A Fusion child is Studio-funded unless it ran on the person's own proxy:
 * Studio-funded thin-provider cost stays broker-owned and Cursor bills its estimate.
 */
export function resolveFusionParserTokenAccounting(input: {
  provider: string;
  thinProvider: string | null;
  fundingSource: "studio" | "personal_subscription";
  providerCostUsd: number | undefined;
}): ParserTokenAccountingDecision {
  return resolveRootParserTokenAccounting({
    provider: input.provider,
    effectiveCore: input.provider === input.thinProvider ? "thin" : "classic",
    fundingSource: input.fundingSource,
    providerCostUsd: input.providerCostUsd,
  });
}
