// worker-engine/src/runtime/runtime-llm-usage-recorder.ts
//
// Persists broker-observed LLM usage (sandbox/proxy/usage-capture.ts) into
// runtime_llm_usage (migration 145). Fire-and-forget from the proxy hot path:
// an insert failure loses one observation-floor row — it must never fail or
// slow the inference passthrough. Settlement happens later in the
// reconciliation sweep, which compares these rows against the turn-reported
// usage_records and bills the team for any unattributed excess.

import type { PgPool } from "@/db/pool.ts";
import { estimateTokenCostUsd } from "@/monitoring/cost-aggregator.ts";
import type { ObservedLlmUsage, ProxyLlmProvider } from "@/sandbox/proxy/usage-capture.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("runtime-llm-usage");

/** Identity of the rt_ token a proxied response was authenticated with. */
export interface RuntimeLlmUsageContext {
  tokenId: string;
  serverId: string;
  teamId: string;
  sessionId: string | null;
}

export type RecordRuntimeLlmUsage = (
  ctx: RuntimeLlmUsageContext,
  provider: ProxyLlmProvider,
  usage: ObservedLlmUsage,
) => void;

export function createRuntimeLlmUsageRecorder(pool: PgPool): RecordRuntimeLlmUsage {
  return (ctx, provider, usage) => {
    const costUsd = estimateTokenCostUsd(usage.model, {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheCreationInputTokens: usage.cacheCreationInputTokens,
      cacheReadInputTokens: usage.cacheReadInputTokens,
    });
    pool
      .query(
        `INSERT INTO runtime_llm_usage (
           token_id, server_id, team_id, session_id, provider, model,
           input_tokens, output_tokens,
           cache_creation_input_tokens, cache_read_input_tokens,
           cost_usd, provider_cost_usd
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          ctx.tokenId,
          ctx.serverId,
          ctx.teamId,
          ctx.sessionId,
          provider,
          usage.model,
          usage.inputTokens,
          usage.outputTokens,
          usage.cacheCreationInputTokens,
          usage.cacheReadInputTokens,
          costUsd,
          usage.providerCostUsd ?? null,
        ],
      )
      .catch((err) => {
        log.error("runtime llm usage observation insert failed", {
          server_id: ctx.serverId,
          token_id: ctx.tokenId,
          provider,
          model: usage.model,
          error: String(err),
        });
      });
  };
}
