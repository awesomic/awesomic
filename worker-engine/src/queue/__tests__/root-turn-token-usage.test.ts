import { describe, expect, mock, test } from "bun:test";
import { createCostAggregator } from "@/monitoring/cost-aggregator.ts";
import type { UsageStore } from "@/monitoring/usage-store.ts";
import type { Logger } from "@/shared/logger.ts";
import { recordRootTurnTokenUsage } from "../root-turn-token-usage.ts";

const log = { info() {}, warn() {}, error() {} } as unknown as Logger;

describe("recordRootTurnTokenUsage", () => {
  test("a Codex turn's 300K delta of GPT-6.1 Sol bills at base rates, not the per-request surcharge", async () => {
    const insertTokenAttempt = mock(async (_params: unknown) => true);
    const costAggregator = createCostAggregator({ insertTokenAttempt } as unknown as UsageStore);

    await recordRootTurnTokenUsage({
      session: {
        provider: "codex",
        provider_session_id: "thread-1",
        codex_usage_cumulative: {
          providerSessionId: "thread-1",
          inputTokens: 1_000_000,
          outputTokens: 50_000,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
        },
      },
      sessionId: "session-1",
      turnId: "message-1",
      attemptIndex: 1,
      // Codex reports the thread's running total; this turn added 300K input and 10K output.
      usage: { model: "gpt-6.1-sol", inputTokens: 1_300_000, outputTokens: 60_000 },
      providerSessionId: "thread-1",
      providerContinuityReset: false,
      providerModel: "gpt-6.1-sol",
      effectiveCore: "classic",
      usageContext: { sessionId: "session-1", fundingSource: "studio" },
      costAggregator,
      store: { updateCodexUsageCumulative: mock(async () => undefined) },
      pool: undefined,
      log,
    });

    // 300,000 × $2 + 10,000 × $10. Priced per request it would be $1.35.
    expect(insertTokenAttempt.mock.calls[0]?.[0]).toMatchObject({
      inputTokens: 300_000,
      outputTokens: 10_000,
      costUsd: 0.7,
      costUsdSource: "local_estimate",
    });
  });
});
