/**
 * Records a direct Anthropic/OpenAI call paid with Studio's key in the
 * `studio_provider_spend` ledger (migration 442), so the credit runway and
 * the read-only Production reports see it (#4724).
 *
 * For calls outside every other spend source: not a customer turn
 * (`usage_records`), the planner and memory refresh (database triggers), or the
 * safety budget. The row is privacy-safe: credit lane, source, cost, time. The
 * cost is estimated from the response's usage with the shared pricing table.
 *
 * Never customer billing, and never in the call's way: the main process binds
 * the pool once at startup, the write is not awaited by callers, and a failure
 * is logged and dropped. Without a bound pool (tests, scripts) it does nothing.
 *
 * `studio-provider-spend-coverage.test.ts` lists every Studio-key call site and
 * fails when a new one neither calls this nor is allow-listed with a reason.
 */
import type { PgPool } from "@/db/pool.ts";
import { estimateTokenCostUsd } from "@/monitoring/cost-aggregator.ts";
import { providerForModel } from "@/monitoring/pricing-table.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("studio-provider-spend");

/** Direct Studio-key calls; the ledger's CHECK (migration 442, widened by 467 and 483) names the same values. */
export const STUDIO_DIRECT_SPEND_SOURCES = [
  "chat_title",
  "chat_recap",
  "compaction",
  "video_review",
  "design_md",
  "human_task_type",
  "next_steps",
] as const;
export type StudioDirectSpendSource = (typeof STUDIO_DIRECT_SPEND_SOURCES)[number];

/** An Anthropic Messages response's `usage`, as the SDK returns it. */
export interface AnthropicMessageUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

let ledgerPool: Pick<PgPool, "query"> | null = null;

/** Called once by the main process; spend is recorded only after this. */
export function bindStudioProviderSpendLedger(pool: Pick<PgPool, "query"> | null): void {
  ledgerPool = pool;
}

function count(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** The credit lane a model's tokens are paid from, or null for another provider. */
function laneFor(model: string): "claude" | "codex" | null {
  const provider = providerForModel(model);
  if (provider === "anthropic") return "claude";
  if (provider === "openai") return "codex";
  return null;
}

/** Records one paid call. Resolves either way; never throws. */
export async function recordStudioProviderSpend(input: {
  source: StudioDirectSpendSource;
  model: string;
  usage: AnthropicMessageUsage | null | undefined;
}): Promise<void> {
  const pool = ledgerPool;
  if (!pool || !input.usage) return;
  try {
    const provider = laneFor(input.model);
    if (!provider) return;
    const costUsd = estimateTokenCostUsd(input.model, {
      inputTokens: count(input.usage.input_tokens),
      outputTokens: count(input.usage.output_tokens),
      cacheCreationInputTokens: count(input.usage.cache_creation_input_tokens),
      cacheReadInputTokens: count(input.usage.cache_read_input_tokens),
    });
    // Below a millionth of a dollar the ledger's NUMERIC(12, 6) would store zero.
    if (!(Number(costUsd.toFixed(6)) > 0)) return;
    await pool.query("INSERT INTO studio_provider_spend (provider, source, cost_usd) VALUES ($1, $2, $3::numeric)", [
      provider,
      input.source,
      costUsd.toFixed(6),
    ]);
  } catch (error) {
    log.warn("studio provider spend not recorded", {
      source: input.source,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
