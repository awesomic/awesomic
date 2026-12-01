/**
 * Tests for cost-aggregator service.
 * Tests token recording, image gen cost recording, per-run costs,
 * total cost, and detailed breakdowns.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { CLOUD_RUNNER_NAME, RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import { overrideLogLevelForTest } from "@/shared/logger.ts";
import type { CostAggregator } from "../cost-aggregator.ts";
import { createCostAggregator, estimateTokenCostUsd, estimateTurnTokenCostUsd } from "../cost-aggregator.ts";
import { REQUEST_TOKEN_PRICING, type TokenPricingGranularity, TURN_TOKEN_PRICING } from "../token-usage-attempt.ts";
import type { UsageStore, UsageSummary } from "../usage-store.ts";

describe("CostAggregator", () => {
  let aggregator: CostAggregator;

  beforeEach(() => {
    aggregator = createCostAggregator();
  });

  describe("recordTokenUsage", () => {
    let restoreLogLevel: () => void;
    beforeEach(() => {
      restoreLogLevel = overrideLogLevelForTest("warn");
    });
    afterEach(() => restoreLogLevel());

    test("records Claude Sonnet token usage with correct cost", () => {
      const entry = aggregator.recordTokenUsage(
        "run-1",
        "claude-sonnet-4-20250514",
        1_000_000, // 1M input tokens
        500_000, // 500K output tokens
      );

      expect(entry.run_id).toBe("run-1");
      expect(entry.model).toBe("claude-sonnet-4-20250514");
      expect(entry.input_tokens).toBe(1_000_000);
      expect(entry.output_tokens).toBe(500_000);
      // Cost: (1M / 1M * $3) + (500K / 1M * $15) = $3 + $7.5 = $10.5
      expect(entry.cost_usd).toBe(10.5);
      expect(typeof entry.recorded_at).toBe("string");
    });

    test("records Claude Haiku token usage with correct cost", () => {
      const entry = aggregator.recordTokenUsage(
        "run-2",
        "claude-haiku-4-20250514",
        2_000_000, // 2M input
        1_000_000, // 1M output
      );

      // Cost: (2M / 1M * $0.25) + (1M / 1M * $1.25) = $0.5 + $1.25 = $1.75
      expect(entry.cost_usd).toBe(1.75);
    });

    test("never bills an unknown model at $0 — falls back to a flagged conservative tier", () => {
      const logged = captureStderr(() => {
        const entry = aggregator.recordTokenUsage("run-3", "claude-unknown-model", 1_000_000, 1_000_000);

        // Conservative anthropic fallback: $15 input + $75 output = $90.
        expect(entry.cost_usd).toBe(90);
        expect(entry.cost_usd_source).toBe("fallback_unknown_model");
      });

      expect(logged).toContain("fell back to a conservative tier");
    });

    test("prices GPT-5 from OpenAI pricing instead of Claude fallback", () => {
      const entry = aggregator.recordTokenUsage("run-gpt", "gpt-5", 1_000_000, 500_000);

      // OpenAI GPT-5: 1M * $1.25 + 0.5M * $10 = $6.25
      expect(entry.cost_usd).toBe(6.25);
      expect(entry.cost_usd_source).toBe("local_estimate");
    });

    test("prices GPT-5 cached input from OpenAI cached input pricing", () => {
      const entry = aggregator.recordTokenUsage("run-gpt-cache", "gpt-5", 900_000, 500_000, undefined, 0, 100_000);

      // OpenAI GPT-5: 900K * $1.25 + 100K cached * $0.125 + 500K * $10 = $6.1375
      expect(entry.cost_usd).toBe(6.1375);
      expect(entry.input_tokens).toBe(1_000_000);
    });

    test("prices Kimi K3 cached input at the published OpenRouter rate", () => {
      const entry = aggregator.recordTokenUsage(
        "run-kimi-cache",
        "moonshotai/kimi-k3",
        1_000_000,
        1_000_000,
        undefined,
        0,
        1_000_000,
      );

      // Kimi K3: 1M * $3 + 1M cached * $0.30 + 1M output * $15 = $18.30.
      expect(entry.cost_usd).toBe(18.3);
      expect(entry.cost_usd_source).toBe("local_estimate");
      expect(entry.model).toBe("moonshotai/kimi-k3");
    });

    test("handles zero tokens", () => {
      const entry = aggregator.recordTokenUsage("run-4", "claude-sonnet-4-6", 0, 0);

      expect(entry.cost_usd).toBe(0);
      expect(entry.input_tokens).toBe(0);
      expect(entry.output_tokens).toBe(0);
    });

    test("records Claude Opus 4.8 token usage with correct cost", () => {
      const entry = aggregator.recordTokenUsage(
        "run-opus",
        "claude-opus-4-8",
        1_000_000, // 1M input tokens
        500_000, // 500K output tokens
      );

      // Opus 4.7 (current $5/$25): (1M/1M * $5) + (500K/1M * $25) = $5 + $12.5 = $17.5
      expect(entry.cost_usd).toBe(17.5);
    });

    test("records Claude Haiku 4.5 token usage with correct cost", () => {
      const entry = aggregator.recordTokenUsage(
        "run-haiku",
        "claude-haiku-4-5-20251001",
        1_000_000, // 1M input tokens
        500_000, // 500K output tokens
      );

      // Cost: (1M / 1M * $1) + (500K / 1M * $5) = $1 + $2.5 = $3.5
      expect(entry.cost_usd).toBe(3.5);
    });

    test("records Claude Opus 4.6 fast token usage with correct cost", () => {
      const entry = aggregator.recordTokenUsage(
        "run-opus-fast",
        "claude-opus-4-6-fast",
        100_000, // 100K input tokens
        50_000, // 50K output tokens
      );

      // Cost: (100K / 1M * $30) + (50K / 1M * $150) = $3 + $7.5 = $10.5
      expect(entry.cost_usd).toBe(10.5);
    });

    test("uses SDK-provided costUSD when present", () => {
      const entry = aggregator.recordTokenUsage("run-x", "claude-opus-4-7", 1000, 500, undefined, 2000, 5000, 0.12345);
      expect(entry.cost_usd).toBe(0.12345);
      expect(entry.cost_usd_source).toBe("sdk");
    });

    test("falls back to local calc when SDK costUSD absent", () => {
      const entry = aggregator.recordTokenUsage(
        "run-y",
        "claude-opus-4-7",
        1_000_000,
        500_000,
        undefined,
        0,
        0,
        undefined,
      );
      // Opus 4.7 (current $5/$25): 1M * 5 + 0.5M * 25 = 5 + 12.5 = 17.5
      expect(entry.cost_usd).toBe(17.5);
      expect(entry.cost_usd_source).toBe("local_estimate");
    });
  });

  describe("recordImageGenCost", () => {
    test("records image generation cost", () => {
      const entry = aggregator.recordImageGenCost("run-1", "google/gemini-3-pro-image", 0.005);

      expect(entry.run_id).toBe("run-1");
      expect(entry.model).toBe("google/gemini-3-pro-image");
      expect(entry.cost_usd).toBe(0.005);
      expect(typeof entry.recorded_at).toBe("string");
    });

    test("rounds cost to 6 decimal places", () => {
      const entry = aggregator.recordImageGenCost("run-1", "test-model", 0.123456789);

      expect(entry.cost_usd).toBe(0.123457);
    });
  });

  describe("getRunCost", () => {
    test("returns zeroed cost for unknown run", () => {
      const cost = aggregator.getRunCost("nonexistent-run");

      expect(cost.run_id).toBe("nonexistent-run");
      expect(cost.claude_tokens.input_tokens).toBe(0);
      expect(cost.claude_tokens.output_tokens).toBe(0);
      expect(cost.claude_tokens.cost_usd).toBe(0);
      expect(cost.claude_tokens.calls).toBe(0);
      expect(cost.image_gen.count).toBe(0);
      expect(cost.image_gen.cost_usd).toBe(0);
      expect(cost.total_usd).toBe(0);
    });

    test("aggregates multiple token usage entries for same run", () => {
      aggregator.recordTokenUsage("run-1", "claude-sonnet-4-6", 100_000, 50_000);
      aggregator.recordTokenUsage("run-1", "claude-sonnet-4-6", 200_000, 100_000);

      const cost = aggregator.getRunCost("run-1");

      expect(cost.claude_tokens.input_tokens).toBe(300_000);
      expect(cost.claude_tokens.output_tokens).toBe(150_000);
      expect(cost.claude_tokens.calls).toBe(2);
      // Cost: (300K/1M * $3) + (150K/1M * $15) = $0.9 + $2.25 = $3.15
      expect(cost.claude_tokens.cost_usd).toBe(3.15);
    });

    test("aggregates token + image costs for same run", () => {
      aggregator.recordTokenUsage("run-1", "claude-sonnet-4-6", 1_000_000, 0);
      aggregator.recordImageGenCost("run-1", "gemini", 0.01);
      aggregator.recordImageGenCost("run-1", "gemini", 0.02);

      const cost = aggregator.getRunCost("run-1");

      expect(cost.claude_tokens.cost_usd).toBe(3); // 1M input * $3/Mtok
      expect(cost.image_gen.count).toBe(2);
      expect(cost.image_gen.cost_usd).toBe(0.03);
      expect(cost.total_usd).toBe(3.03);
    });

    test("isolates costs between different runs", () => {
      aggregator.recordTokenUsage("run-1", "claude-sonnet-4-6", 1_000_000, 0);
      aggregator.recordTokenUsage("run-2", "claude-haiku-4", 1_000_000, 0);

      const cost1 = aggregator.getRunCost("run-1");
      const cost2 = aggregator.getRunCost("run-2");

      expect(cost1.claude_tokens.cost_usd).toBe(3); // Sonnet pricing
      expect(cost2.claude_tokens.cost_usd).toBe(0.25); // Haiku pricing
    });
  });

  describe("getTotalCost", () => {
    test("returns 0 when no costs recorded", () => {
      expect(aggregator.getTotalCost()).toBe(0);
    });

    test("sums all token and image costs across all runs", () => {
      aggregator.recordTokenUsage("run-1", "claude-sonnet-4-6", 1_000_000, 0); // $3
      aggregator.recordTokenUsage("run-2", "claude-haiku-4", 1_000_000, 0); // $0.25
      aggregator.recordImageGenCost("run-1", "gemini", 0.01);
      aggregator.recordImageGenCost("run-2", "gemini", 0.02);

      const total = aggregator.getTotalCost();

      // $3 + $0.25 + $0.01 + $0.02 = $3.28
      expect(total).toBe(3.28);
    });
  });

  describe("getCostBreakdown", () => {
    test("returns zeroed breakdown when no costs recorded", () => {
      const breakdown = aggregator.getCostBreakdown();

      expect(breakdown.claude_tokens.input_tokens).toBe(0);
      expect(breakdown.claude_tokens.output_tokens).toBe(0);
      expect(breakdown.claude_tokens.cost_usd).toBe(0);
      expect(breakdown.claude_tokens.calls).toBe(0);
      expect(breakdown.image_gen.count).toBe(0);
      expect(breakdown.image_gen.cost_usd).toBe(0);
      expect(breakdown.total_usd).toBe(0);
    });

    test("aggregates all costs across all runs", () => {
      aggregator.recordTokenUsage("run-1", "claude-sonnet-4-6", 500_000, 200_000);
      aggregator.recordTokenUsage("run-2", "claude-sonnet-4-6", 300_000, 100_000);
      aggregator.recordImageGenCost("run-1", "gemini", 0.01);
      aggregator.recordImageGenCost("run-2", "gemini", 0.015);

      const breakdown = aggregator.getCostBreakdown();

      expect(breakdown.claude_tokens.input_tokens).toBe(800_000);
      expect(breakdown.claude_tokens.output_tokens).toBe(300_000);
      expect(breakdown.claude_tokens.calls).toBe(2);
      // (800K/1M * $3) + (300K/1M * $15) = $2.4 + $4.5 = $6.9
      expect(breakdown.claude_tokens.cost_usd).toBe(6.9);
      expect(breakdown.image_gen.count).toBe(2);
      expect(breakdown.image_gen.cost_usd).toBe(0.025);
      expect(breakdown.total_usd).toBe(6.925);
    });
  });

  describe("recordConnectorUsageCost", () => {
    const ctx = { sessionId: "session-apps" };

    test("adds app usage to its own bucket, the run total, and the session spend", () => {
      aggregator.recordTokenUsage("session-apps", "claude-sonnet-4-6", 1_000_000, 0, ctx);
      aggregator.recordImageGenCost("session-apps", "gemini", 0.04, ctx);
      aggregator.recordConnectorUsageCost("session-apps", "composio:call:gmail:GMAIL_FETCH_EMAILS", 0.0005);
      aggregator.recordConnectorUsageCost("session-apps", "composio:connect:gmail", 0.1);

      const run = aggregator.getRunCost("session-apps");
      expect(run.connector_usage).toEqual({ count: 2, cost_usd: 0.1005 });
      expect(run.image_gen.cost_usd).toBe(0.04);
      expect(run.total_usd).toBe(3.1405);
      expect(aggregator.getSessionCostUsd("session-apps")).toBe(3.1405);

      const breakdown = aggregator.getCostBreakdown();
      expect(breakdown.connector_usage).toEqual({ count: 2, cost_usd: 0.1005 });
      expect(breakdown.total_usd).toBe(3.1405);
      expect(aggregator.getTotalCost()).toBe(3.1405);
    });

    test("writes nothing: the apps service already billed the call to its own payer", async () => {
      const insert = mock(async () => {});
      createCostAggregator({ insert } as unknown as UsageStore).recordConnectorUsageCost(
        "session-apps",
        "composio:call:gmail:GMAIL_FETCH_EMAILS",
        0.0005,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(insert).not.toHaveBeenCalled();
    });

    test("reset clears app usage", () => {
      aggregator.recordConnectorUsageCost("session-apps", "composio:connect:gmail", 0.1);
      aggregator.reset();
      expect(aggregator.getCostBreakdown().connector_usage).toEqual({ count: 0, cost_usd: 0 });
      expect(aggregator.getSessionCostUsd("session-apps")).toBe(0);
    });
  });

  describe("reset", () => {
    test("clears all tracked costs", () => {
      aggregator.recordTokenUsage("run-1", "claude-sonnet-4-6", 1_000_000, 500_000);
      aggregator.recordImageGenCost("run-1", "gemini", 0.05);

      expect(aggregator.getTotalCost()).toBeGreaterThan(0);

      aggregator.reset();

      expect(aggregator.getTotalCost()).toBe(0);
      expect(aggregator.getCostBreakdown().claude_tokens.calls).toBe(0);
      expect(aggregator.getCostBreakdown().image_gen.count).toBe(0);

      const runCost = aggregator.getRunCost("run-1");
      expect(runCost.total_usd).toBe(0);
    });
  });

  describe("usageStore persistence", () => {
    test(`keeps Vercel as the default sandbox model and persists the closed ${CLOUD_RUNNER_NAME} model`, async () => {
      const insertCalls: Array<Record<string, unknown>> = [];
      const mockStore = {
        insert: mock(async (params: unknown) => insertCalls.push(params as Record<string, unknown>)),
      } as unknown as UsageStore;
      const agg = createCostAggregator(mockStore);

      const defaultEntry = agg.recordSandboxComputeCost("session-vercel", 0.01);
      const cloudRunnerEntry = agg.recordSandboxComputeCost(
        `session-${RUNTIME_PROVIDER_CLOUD_RUNNER}`,
        0.02,
        { sessionId: `session-${RUNTIME_PROVIDER_CLOUD_RUNNER}`, fundingSource: "studio" },
        { awake_ms: 60_000 },
        `${RUNTIME_PROVIDER_CLOUD_RUNNER}_vm`,
      );

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(defaultEntry.model).toBe("vercel_sandbox");
      expect(cloudRunnerEntry.model).toBe(`${RUNTIME_PROVIDER_CLOUD_RUNNER}_vm`);
      expect(insertCalls.map(({ type, model }) => ({ type, model }))).toEqual([
        { type: "sandbox_compute", model: "vercel_sandbox" },
        { type: "sandbox_compute", model: `${RUNTIME_PROVIDER_CLOUD_RUNNER}_vm` },
      ]);
    });

    test("passes video_gen type to usageStore for video costs", async () => {
      const insertCalls: Array<Record<string, unknown>> = [];
      const mockStore: UsageStore = {
        insertTokenAttempt: mock(async () => true),
        insert: mock(async (params) => {
          insertCalls.push(params as unknown as Record<string, unknown>);
        }),
        getSummary: mock(async () => ({}) as unknown as UsageSummary),
        getByUser: mock(async () => []),
        getTeamProfitability: mock(async () => []),
        getByModel: mock(async () => []),
        getByRole: mock(async () => []),
        getByTask: mock(async () => []),
        getDaily: mock(async () => []),
        getRunUsage: mock(async () => null),
        getUserUsageDetail: mock(async () => null),
        getCacheStats: mock(async () => []),
      };

      const agg = createCostAggregator(mockStore);
      agg.recordImageGenCost(
        "run-1",
        "bytedance/seedance-1.5-pro",
        0.21,
        { phase: "ui_design", role: "ui_designer" },
        "video_gen",
      );

      // Wait for async insert
      await new Promise((r) => setTimeout(r, 10));

      expect(mockStore.insert).toHaveBeenCalledTimes(1);
      expect(insertCalls[0]?.type).toBe("video_gen");
      expect(insertCalls[0]?.model).toBe("bytedance/seedance-1.5-pro");
      expect(insertCalls[0]?.costUsd).toBe(0.21);
      expect(insertCalls[0]?.phase).toBe("ui_design");
      expect(insertCalls[0]?.role).toBe("ui_designer");
    });

    test("passes media idempotency and fallback provenance to usageStore", async () => {
      const insertCalls: Array<Record<string, unknown>> = [];
      const outcomes: Array<{ recorded: boolean }> = [];
      const mockStore: UsageStore = {
        insertTokenAttempt: mock(async () => true),
        insert: mock(async (params) => {
          insertCalls.push(params as unknown as Record<string, unknown>);
        }),
        getSummary: mock(async () => ({}) as unknown as UsageSummary),
        getByUser: mock(async () => []),
        getTeamProfitability: mock(async () => []),
        getByModel: mock(async () => []),
        getByRole: mock(async () => []),
        getByTask: mock(async () => []),
        getDaily: mock(async () => []),
        getRunUsage: mock(async () => null),
        getUserUsageDetail: mock(async () => null),
        getCacheStats: mock(async () => []),
      };

      createCostAggregator(mockStore).recordImageGenCost(
        "session-1",
        "bytedance/seedance-2.0-fast",
        1,
        { sessionId: "session-1" },
        "video_gen",
        {
          idempotencyKey: "mcp_media:session-1:tool-1",
          costUsdSource: "local_estimate",
          onPersistenceOutcome: (recorded) => outcomes.push({ recorded }),
        },
      );

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(insertCalls[0]).toMatchObject({
        idempotencyKey: "mcp_media:session-1:tool-1",
        costUsdSource: "local_estimate",
      });
      expect(outcomes).toEqual([{ recorded: true }]);
    });

    test("passes image_gen type to usageStore for image costs (default)", async () => {
      const insertCalls: Array<Record<string, unknown>> = [];
      const mockStore: UsageStore = {
        insertTokenAttempt: mock(async () => true),
        insert: mock(async (params) => {
          insertCalls.push(params as unknown as Record<string, unknown>);
        }),
        getSummary: mock(async () => ({}) as unknown as UsageSummary),
        getByUser: mock(async () => []),
        getTeamProfitability: mock(async () => []),
        getByModel: mock(async () => []),
        getByRole: mock(async () => []),
        getByTask: mock(async () => []),
        getDaily: mock(async () => []),
        getRunUsage: mock(async () => null),
        getUserUsageDetail: mock(async () => null),
        getCacheStats: mock(async () => []),
      };

      const agg = createCostAggregator(mockStore);
      agg.recordImageGenCost("run-1", "google/gemini-3-pro-image", 0.005);

      await new Promise((r) => setTimeout(r, 10));

      expect(mockStore.insert).toHaveBeenCalledTimes(1);
      expect(insertCalls[0]?.type).toBe("image_gen");
    });

    test("passes token type to usageStore for LLM calls", async () => {
      const insertCalls: Array<Record<string, unknown>> = [];
      const mockStore: UsageStore = {
        insertTokenAttempt: mock(async () => true),
        insert: mock(async (params) => {
          insertCalls.push(params as unknown as Record<string, unknown>);
        }),
        getSummary: mock(async () => ({}) as unknown as UsageSummary),
        getByUser: mock(async () => []),
        getTeamProfitability: mock(async () => []),
        getByModel: mock(async () => []),
        getByRole: mock(async () => []),
        getByTask: mock(async () => []),
        getDaily: mock(async () => []),
        getRunUsage: mock(async () => null),
        getUserUsageDetail: mock(async () => null),
        getCacheStats: mock(async () => []),
      };

      const agg = createCostAggregator(mockStore);
      agg.recordTokenUsage("run-1", "claude-opus-4-7", 1000, 500, { phase: "research", role: "researcher" });

      await new Promise((r) => setTimeout(r, 10));

      expect(mockStore.insert).toHaveBeenCalledTimes(1);
      expect(insertCalls[0]?.type).toBe("token");
      expect(insertCalls[0]?.model).toBe("claude-opus-4-7");
      expect(insertCalls[0]?.phase).toBe("research");
    });

    test("awaits the attempt writer and indexes only the inserted token bill", async () => {
      const attemptCalls: Array<Record<string, unknown>> = [];
      let call = 0;
      const mockStore: UsageStore = {
        insertTokenAttempt: mock(async (params) => {
          attemptCalls.push(params as unknown as Record<string, unknown>);
          call += 1;
          return call === 1;
        }),
        insert: mock(async () => undefined),
        getSummary: mock(async () => ({}) as unknown as UsageSummary),
        getByUser: mock(async () => []),
        getTeamProfitability: mock(async () => []),
        getByModel: mock(async () => []),
        getByRole: mock(async () => []),
        getByTask: mock(async () => []),
        getDaily: mock(async () => []),
        getRunUsage: mock(async () => null),
        getUserUsageDetail: mock(async () => null),
        getCacheStats: mock(async () => []),
      };
      const agg = createCostAggregator(mockStore);
      const args = [
        "session-1",
        "claude-opus-4-7",
        100,
        20,
        { sessionId: "session-1", authSource: "studio" as const, fundingSource: "studio" as const },
        0,
        0,
        undefined,
        { input_tokens: 100 },
        {
          messageId: "message-1",
          attemptIndex: 1,
          occurrenceKey: "root",
          codexUsageCumulative: null,
          pricing: TURN_TOKEN_PRICING,
        },
      ] as const;

      expect((await agg.recordTokenUsageAttempt(...args)).inserted).toBe(true);
      expect((await agg.recordTokenUsageAttempt(...args)).inserted).toBe(false);

      expect(attemptCalls).toHaveLength(2);
      expect(attemptCalls[0]).toMatchObject({
        messageId: "message-1",
        attemptIndex: 1,
        occurrenceKey: "root",
        type: "token",
      });
      expect(agg.getRunCost("session-1").claude_tokens.calls).toBe(1);
    });

    test("retries an ambiguous attempt write with the same identity before failing", async () => {
      const insertTokenAttempt = mock(async (_params: unknown) => {
        throw new Error("database unavailable");
      });
      const mockStore = {
        insertTokenAttempt,
        insert: mock(async () => undefined),
      } as unknown as UsageStore;
      const agg = createCostAggregator(mockStore);

      await expect(
        agg.recordTokenUsageAttempt(
          "session-1",
          "claude-opus-4-7",
          100,
          20,
          { sessionId: "session-1" },
          0,
          0,
          undefined,
          {},
          { messageId: "message-1", attemptIndex: 1, occurrenceKey: "root", pricing: TURN_TOKEN_PRICING },
        ),
      ).rejects.toThrow("database unavailable");
      expect(insertTokenAttempt).toHaveBeenCalledTimes(3);
      expect(insertTokenAttempt.mock.calls.map(([params]) => params)).toEqual([
        expect.objectContaining({ messageId: "message-1", attemptIndex: 1, occurrenceKey: "root" }),
        expect.objectContaining({ messageId: "message-1", attemptIndex: 1, occurrenceKey: "root" }),
        expect.objectContaining({ messageId: "message-1", attemptIndex: 1, occurrenceKey: "root" }),
      ]);
    });

    test("treats an ambiguous committed retry as the existing bill", async () => {
      let call = 0;
      const insertTokenAttempt = mock(async (_params: unknown) => {
        call += 1;
        if (call === 1) throw new Error("connection lost after commit");
        return false;
      });
      const agg = createCostAggregator({ insertTokenAttempt } as unknown as UsageStore);

      const result = await agg.recordTokenUsageAttempt(
        "session-1",
        "claude-opus-4-7",
        100,
        20,
        { sessionId: "session-1" },
        0,
        0,
        undefined,
        {},
        { messageId: "message-1", attemptIndex: 1, occurrenceKey: "root", pricing: TURN_TOKEN_PRICING },
      );

      expect(result.inserted).toBe(false);
      expect(insertTokenAttempt).toHaveBeenCalledTimes(2);
      expect(agg.getRunCost("session-1").claude_tokens.calls).toBe(0);
    });

    test("records estimated tokens at $0 as a marked local estimate, whatever price was passed", async () => {
      const insertTokenAttempt = mock(async (_params: unknown) => true);
      const agg = createCostAggregator({ insertTokenAttempt } as unknown as UsageStore);

      const result = await agg.recordTokenUsageAttempt(
        "session-1",
        "cursor/gemini-3.1-pro",
        40_000,
        2_000,
        { sessionId: "session-1" },
        0,
        0,
        undefined,
        { model_calls: 3 },
        {
          messageId: "message-1",
          attemptIndex: 1,
          occurrenceKey: "root",
          pricing: TURN_TOKEN_PRICING,
          usageEstimate: "unreported_turn",
        },
      );

      expect(result.entry).toMatchObject({
        cost_usd: 0,
        studio_billable_cost_usd: 0,
        cost_usd_source: "local_estimate",
      });
      expect(insertTokenAttempt.mock.calls[0]?.[0]).toMatchObject({
        costUsd: 0,
        costUsdSource: "local_estimate",
        inputTokens: 40_000,
        outputTokens: 2_000,
        rawUsageJson: { model_calls: 3, usage_estimate: "unreported_turn" },
      });
      expect(agg.getSessionCostUsd("session-1")).toBe(0);
    });
  });
});

function captureStderr(fn: () => void): string {
  const originalWrite = process.stderr.write;
  let logged = "";
  process.stderr.write = ((chunk: string | Uint8Array) => {
    logged += String(chunk);
    return true;
  }) as unknown as typeof process.stderr.write;
  try {
    fn();
  } finally {
    process.stderr.write = originalWrite;
  }
  return logged;
}

describe("estimateTokenCostUsd", () => {
  test("prices Fable 5.1 cache reads explicitly without changing Anthropic cache writes", () => {
    expect(
      estimateTokenCostUsd("claude-fable-5-1", {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 1_000_000,
        cacheCreationInputTokens: 1_000_000,
      }),
    ).toBe(12.75);
    expect(
      estimateTokenCostUsd("claude-fable-5", {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 1_000_000,
        cacheCreationInputTokens: 1_000_000,
      }),
    ).toBe(13.5);
  });

  test("prices Opus 5.5 cache reads at $0.20 and cache writes at 1.25x its $4 input", () => {
    // cacheRead 1M×$0.20 + cacheCreation 1M×$5 = $5.20
    expect(
      estimateTokenCostUsd("claude-opus-5-5", {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 1_000_000,
        cacheCreationInputTokens: 1_000_000,
      }),
    ).toBeCloseTo(5.2, 10);
  });

  test("prices Haiku 5.5 at its short-prompt rate up to 100K tokens and 5x above", () => {
    // 100,000 × $0.10 + 10,000 × $0.50 = $0.01 + $0.005 — no multiplier at the threshold.
    expect(estimateTokenCostUsd("claude-haiku-5-5", { inputTokens: 100_000, outputTokens: 10_000 })).toBe(0.015);
    // 50,001 uncached + 50,000 cache read = 100,001 prompt tokens → whole request at 5x:
    // 50,001 × $0.50 + 50,000 × $0.05 + 10,000 × $2.50 = $0.0250005 + $0.0025 + $0.025.
    expect(
      estimateTokenCostUsd("claude-haiku-5-5", {
        inputTokens: 50_001,
        cacheReadInputTokens: 50_000,
        outputTokens: 10_000,
      }),
    ).toBeCloseTo(0.0525005, 5);
    // 200,000 cache writes: 200,000 × $0.10 × 1.25 × 5 = $0.125.
    expect(
      estimateTokenCostUsd("claude-haiku-5-5", { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 200_000 }),
    ).toBeCloseTo(0.125, 7);
  });

  test("Sonnet 5.5 bills cache reads at 0.1x and writes at 1.25x its $2 input", () => {
    // cacheRead 1M×$0.20 + cacheCreation 1M×$2.50 = $2.70
    expect(
      estimateTokenCostUsd("claude-sonnet-5-5", {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 1_000_000,
        cacheCreationInputTokens: 1_000_000,
      }),
    ).toBeCloseTo(2.7, 10);
  });

  test("prices Opus 4.8 from the same table + cache multipliers as billing", () => {
    // input 1M×$5 + output 1M×$25 + cacheRead 2M×$0.50 + cacheCreation 1M×$6.25 = $37.25
    const cost = estimateTokenCostUsd("claude-opus-4-8", {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadInputTokens: 2_000_000,
      cacheCreationInputTokens: 1_000_000,
    });
    expect(cost).toBeCloseTo(37.25, 5);
  });

  test("cache read bills at the cheap rate, not full input", () => {
    expect(
      estimateTokenCostUsd("claude-opus-4-8", { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 1_000_000 }),
    ).toBeCloseTo(0.5, 5);
  });

  test("Kimi cached pricing does not change fallback cache multipliers for other providers", () => {
    const fallbackUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 1_000_000,
      cacheCreationInputTokens: 1_000_000,
    };

    expect(estimateTokenCostUsd("claude-unknown-model", fallbackUsage)).toBe(20.25);
    // Z.ai fallback = most expensive standard row (GLM 5.3, $1.40): 0.1x read + 1.25x write.
    expect(estimateTokenCostUsd("z-ai/unknown-model", fallbackUsage)).toBe(1.89);
    expect(estimateTokenCostUsd("some-brand-new-frontier-model", fallbackUsage)).toBe(20.25);
  });

  test("gpt-5.5 reproduces the real prod record: uncached@$5 + cached@$0.50 + output@$30", () => {
    // Real prod usage_records row 2026-06-13 (uncached 1,945,032 / cached
    // 26,698,752 / output 114,430, with 33,185 reasoning tokens INSIDE output).
    // Stored cost_usd was $26.5074 — reproduced here. Reasoning is not a separate
    // term: it lives inside output_tokens (Codex Responses-API convention), so the
    // cost is correct without an explicit reasoning charge. #7 confirmed: no bug.
    expect(
      estimateTokenCostUsd("gpt-5.5", {
        inputTokens: 1_945_032,
        outputTokens: 114_430,
        cacheReadInputTokens: 26_698_752,
      }),
    ).toBeCloseTo(26.507436, 5);
  });

  test("GPT-5.6 applies long-context pricing only above 272K total input tokens", () => {
    expect(estimateTokenCostUsd("gpt-5.6-luna", { inputTokens: 272_000, outputTokens: 100_000 })).toBe(0.872);

    for (const [model, expectedCost] of [
      ["gpt-5.6-sol", 7.23],
      // 273,000 × $2 × 2 + 100,000 × $12 × 1.5
      ["gpt-5.6-terra", 2.892],
      ["gpt-5.6-luna", 1.446],
    ] as const) {
      expect(estimateTokenCostUsd(model, { inputTokens: 273_000, outputTokens: 100_000 })).toBe(expectedCost);
    }
  });

  test("GPT-6 Astra shares the 272K long-context contract at its own $10/$50 base rate", () => {
    // 272,000 × $10 + 100,000 × $50 = $2.72 + $5.00 — no multiplier at the threshold.
    expect(estimateTokenCostUsd("gpt-6-astra", { inputTokens: 272_000, outputTokens: 100_000 })).toBe(7.72);
    // 273,000 × $10 × 2 + 100,000 × $50 × 1.5 = $5.46 + $7.50 — whole request re-rated.
    expect(estimateTokenCostUsd("gpt-6-astra", { inputTokens: 273_000, outputTokens: 100_000 })).toBe(12.96);
  });

  test("GPT-5.6 Terra bills its published $2.50 cache-write rate", () => {
    // 200,000 write tokens stay under the 272K threshold: 200,000 × $2.50 = $0.50.
    expect(
      estimateTokenCostUsd("gpt-5.6-terra", { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 200_000 }),
    ).toBe(0.5);
  });

  test("GPT-6.1 Sol and GPT-6 Luna share the 272K long-context contract and their published write rates", () => {
    // 272,000 × $2 + 100,000 × $10 = $0.544 + $1.00 — no multiplier at the threshold.
    expect(estimateTokenCostUsd("gpt-6.1-sol", { inputTokens: 272_000, outputTokens: 100_000 })).toBe(1.544);
    // 273,000 × $2 × 2 + 100,000 × $10 × 1.5 = $1.092 + $1.50.
    expect(estimateTokenCostUsd("gpt-6.1-sol", { inputTokens: 273_000, outputTokens: 100_000 })).toBe(2.592);
    // 273,000 × $0.10 × 2 + 100,000 × $0.50 × 1.5 = $0.0546 + $0.075.
    expect(estimateTokenCostUsd("gpt-6-luna", { inputTokens: 273_000, outputTokens: 100_000 })).toBe(0.1296);
    // 200,000 cache writes stay under 272K: × $2.50 (Sol) and × $0.125 (Luna).
    const writes = { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 200_000 };
    expect(estimateTokenCostUsd("gpt-6.1-sol", writes)).toBe(0.5);
    expect(estimateTokenCostUsd("gpt-6-luna", writes)).toBe(0.025);
  });

  test("GPT-6.1 Terra shares the 272K long-context contract and its published $1.25 write rate", () => {
    // 272,000 × $1 + 100,000 × $5 = $0.272 + $0.50 — no multiplier at the threshold.
    expect(estimateTokenCostUsd("gpt-6.1-terra", { inputTokens: 272_000, outputTokens: 100_000 })).toBe(0.772);
    // 273,000 × $1 × 2 + 100,000 × $5 × 1.5 = $0.546 + $0.75.
    expect(estimateTokenCostUsd("gpt-6.1-terra", { inputTokens: 273_000, outputTokens: 100_000 })).toBe(1.296);
    // 200,000 cache writes stay under 272K: × $1.25.
    expect(
      estimateTokenCostUsd("gpt-6.1-terra", { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 200_000 }),
    ).toBe(0.25);
  });

  test("GPT-5.6 long-context pricing covers uncached, cached-read, and output tokens", () => {
    expect(
      estimateTokenCostUsd("gpt-5.6-luna", {
        inputTokens: 223_000,
        cacheReadInputTokens: 50_000,
        outputTokens: 100_000,
      }),
    ).toBe(1.356);
  });

  test("GPT-6 Astra bills cache writes at its published $12.50 rate and counts cached reads toward 272K", () => {
    // 200,000 write tokens stay under the 272K threshold: 200,000 × $12.50 = $2.50.
    expect(
      estimateTokenCostUsd("gpt-6-astra", { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 200_000 }),
    ).toBe(2.5);
    // 172,000 uncached + 100,001 cached read = 272,001 total input → whole request re-rated:
    // 172,000 × $10 × 2 + 100,001 × $1 × 2 + 100,000 × $50 × 1.5 = $3.44 + $0.200002 + $7.50.
    expect(
      estimateTokenCostUsd("gpt-6-astra", {
        inputTokens: 172_000,
        cacheReadInputTokens: 100_001,
        outputTokens: 100_000,
      }),
    ).toBeCloseTo(11.140002, 6);
  });

  test("Composer 2.5 bills cache reads at Cursor's published $0.20 rate, not 0.1x input", () => {
    // input 1M×$0.50 + output 1M×$2.50 + cacheRead 1M×$0.20 = $3.20
    expect(
      estimateTokenCostUsd("cursor/composer-2.5", {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cacheReadInputTokens: 1_000_000,
      }),
    ).toBe(3.2);
    // Cursor publishes no separate cache-write charge, so a reported write bills at the $0.50 input rate.
    expect(
      estimateTokenCostUsd("cursor/composer-2.5", {
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationInputTokens: 1_000_000,
      }),
    ).toBe(0.5);
  });

  test("Grok 4.7 bills cache reads at the published $0.50 rate and never a long-input surcharge", () => {
    // 1M×$2 + 1M×$6 at standard rates: no 2x, because Cursor reports a whole turn's usage at once.
    expect(estimateTokenCostUsd("cursor/grok-4.7-high", { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(8);
    // Two 150K requests in one turn arrive as one 300K total and still bill at standard rates:
    // 300K×$2 + 2K×$6 = $0.612, not the $1.224 a per-request 256K rule would charge.
    expect(estimateTokenCostUsd("cursor/grok-4.7-high", { inputTokens: 300_000, outputTokens: 2_000 })).toBeCloseTo(
      0.612,
      10,
    );
    // Cached reads at $0.50: 200K×$2 + 56K×$0.50 + 10K×$6 = $0.488.
    expect(
      estimateTokenCostUsd("cursor/grok-4.7-high", {
        inputTokens: 200_000,
        cacheReadInputTokens: 56_000,
        outputTokens: 10_000,
      }),
    ).toBeCloseTo(0.488, 10);
    // No published cache-write charge, so a reported write bills at the $2 input rate.
    expect(
      estimateTokenCostUsd("cursor/grok-4.7-high", {
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationInputTokens: 100_000,
      }),
    ).toBeCloseTo(0.2, 10);
    // Grok 4.6's row carries no cached rate (unchanged here), so it keeps the 0.1x read multiplier: 1M×$2×0.1 = $0.20.
    expect(
      estimateTokenCostUsd("cursor/cursor-grok-4.6-high", {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 1_000_000,
      }),
    ).toBeCloseTo(0.2, 10);
  });

  test("an unpriced xAI id keeps the 0.1x read fallback, not a published row's cached rate", () => {
    // The xAI fallback's cached rate is a max over rows, never a price: 1M×$2×0.1 = $0.20.
    expect(
      estimateTokenCostUsd("grok-5", { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 1_000_000 }),
    ).toBeCloseTo(0.2, 10);
  });

  test("an unpriced Cursor id keeps the conservative 0.1x read / 1.25x write fallback", () => {
    // Cursor fallback input is the priciest routable row ($10): 1M×$1.00 read + 1M×$12.50 write.
    expect(
      estimateTokenCostUsd("cursor/composer-9", {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 1_000_000,
        cacheCreationInputTokens: 1_000_000,
      }),
    ).toBe(13.5);
  });

  test("gpt-5.5 cache creation preserves the existing 1x base-input behavior", () => {
    expect(
      estimateTokenCostUsd("gpt-5.5", {
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationInputTokens: 1_000_000,
      }),
    ).toBe(5);
  });
});

describe("estimateTurnTokenCostUsd", () => {
  test("a GPT-6.1 Sol turn of two 150K requests bills its 300K total at base rates", () => {
    const turn = { inputTokens: 300_000, outputTokens: 10_000 };
    // 300,000 × $2 + 10,000 × $10: no request in the turn crossed 272K.
    expect(estimateTurnTokenCostUsd("gpt-6.1-sol", turn)).toBe(0.7);
    // The same counts as one request carry OpenAI's 2x input / 1.5x output.
    expect(estimateTokenCostUsd("gpt-6.1-sol", turn)).toBe(1.35);
  });

  test("a Haiku 5.5 turn of 150K prompt tokens bills at base rates", () => {
    const turn = { inputTokens: 150_000, outputTokens: 10_000 };
    // 150,000 × $0.10 + 10,000 × $0.50, not the 5x long-prompt rate.
    expect(estimateTurnTokenCostUsd("claude-haiku-5-5", turn)).toBe(0.02);
    expect(estimateTokenCostUsd("claude-haiku-5-5", turn)).toBe(0.1);
  });

  test("below every threshold the turn and request pricers agree", () => {
    const usage = { inputTokens: 200_000, outputTokens: 10_000, cacheReadInputTokens: 50_000 };
    for (const model of ["gpt-6.1-sol", "claude-opus-4-8", "cursor/grok-4.7-high"]) {
      expect(estimateTurnTokenCostUsd(model, usage)).toBe(estimateTokenCostUsd(model, usage));
    }
  });
});

describe("recordTokenUsageAttempt pricing granularity", () => {
  async function recordGpt61SolRow(pricing: TokenPricingGranularity, sdkCostUSD?: number) {
    const insertTokenAttempt = mock(async (_params: unknown) => true);
    const aggregator = createCostAggregator({ insertTokenAttempt } as unknown as UsageStore);
    const { entry } = await aggregator.recordTokenUsageAttempt(
      "session-1",
      "gpt-6.1-sol",
      300_000,
      10_000,
      { sessionId: "session-1" },
      0,
      0,
      sdkCostUSD,
      {},
      { messageId: "message-1", attemptIndex: 1, occurrenceKey: "root", pricing },
    );
    return { entry, persisted: insertTokenAttempt.mock.calls[0]?.[0] };
  }

  test("a turn row without a provider cost bills its 300K total at base rates", async () => {
    const { entry, persisted } = await recordGpt61SolRow(TURN_TOKEN_PRICING);
    expect(entry).toMatchObject({ cost_usd: 0.7, studio_billable_cost_usd: 0.7, cost_usd_source: "local_estimate" });
    expect(persisted).toMatchObject({ costUsd: 0.7, costUsdSource: "local_estimate" });
  });

  test("a single-request row keeps the long-context surcharge", async () => {
    const { entry } = await recordGpt61SolRow(REQUEST_TOKEN_PRICING);
    expect(entry.cost_usd).toBe(1.35);
  });

  test("a supplied provider cost is still billed verbatim", async () => {
    const { entry } = await recordGpt61SolRow(TURN_TOKEN_PRICING, 0.42);
    expect(entry).toMatchObject({ cost_usd: 0.42, cost_usd_source: "sdk" });
  });
});

describe("getSessionCostUsd", () => {
  test("sums token + image cost recorded under a session key", () => {
    const aggregator = createCostAggregator();
    // sdkCostUSD (8th arg) pins the cost deterministically; sessionId is the runId arg on the v2 path.
    aggregator.recordTokenUsage("session-x", "claude-opus-4-8", 0, 0, { sessionId: "session-x" }, 0, 0, 1.5);
    aggregator.recordTokenUsage("session-x", "claude-opus-4-8", 0, 0, { sessionId: "session-x" }, 0, 0, 2.5);
    aggregator.recordImageGenCost("session-x", "img-model", 0.3, { sessionId: "session-x" });

    expect(aggregator.getSessionCostUsd("session-x")).toBeCloseTo(4.3, 5);
    expect(aggregator.getSessionCostUsd("other")).toBe(0);
  });

  test("excludes personal root tokens while preserving total cost evidence", () => {
    const aggregator = createCostAggregator();
    const personal = aggregator.recordTokenUsage(
      "session-personal",
      "gpt-5",
      0,
      0,
      {
        sessionId: "session-personal",
        providerAuthSelectionId: "selection-1",
        authSource: "user_subscription",
        fundingSource: "personal_subscription",
      },
      0,
      0,
      4.25,
    );
    aggregator.recordImageGenCost("session-personal", "img-model", 0.3, {
      sessionId: "session-personal",
      authSource: "studio",
      fundingSource: "studio",
    });

    expect(personal.cost_usd).toBe(4.25);
    expect(personal.studio_billable_cost_usd).toBe(0);
    expect(aggregator.getRunCost("session-personal").total_usd).toBe(4.55);
    expect(aggregator.getSessionCostUsd("session-personal")).toBe(0.3);
  });
});

describe("runtime server tagging (migration 144)", () => {
  function mockUsageStore(insertCalls: Array<Record<string, unknown>>): UsageStore {
    return {
      insertTokenAttempt: mock(async () => true),
      insert: mock(async (params) => {
        insertCalls.push(params as unknown as Record<string, unknown>);
      }),
      getSummary: mock(async () => ({}) as unknown as UsageSummary),
      getByUser: mock(async () => []),
      getTeamProfitability: mock(async () => []),
      getByModel: mock(async () => []),
      getByRole: mock(async () => []),
      getByTask: mock(async () => []),
      getDaily: mock(async () => []),
      getRunUsage: mock(async () => null),
      getUserUsageDetail: mock(async () => null),
      getCacheStats: mock(async () => []),
    };
  }

  test("recordTokenUsage forwards ctx.runtimeServerId to the usage store", async () => {
    const insertCalls: Array<Record<string, unknown>> = [];
    const agg = createCostAggregator(mockUsageStore(insertCalls));

    agg.recordTokenUsage("session-1", "claude-fable-5", 100, 50, {
      sessionId: "session-1",
      runtimeServerId: "server-9",
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(insertCalls[0]?.runtimeServerId).toBe("server-9");
    expect(insertCalls[0]?.sessionId).toBe("session-1");
  });

  test("recordImageGenCost forwards ctx.runtimeServerId; absent ctx stays undefined", async () => {
    const insertCalls: Array<Record<string, unknown>> = [];
    const agg = createCostAggregator(mockUsageStore(insertCalls));

    agg.recordImageGenCost("session-1", "google/gemini-3-pro-image", 0.005, {
      sessionId: "session-1",
      runtimeServerId: "server-9",
    });
    agg.recordTokenUsage("session-1", "claude-fable-5", 1, 1, { sessionId: "session-1" });
    await new Promise((r) => setTimeout(r, 10));

    expect(insertCalls[0]?.runtimeServerId).toBe("server-9");
    expect(insertCalls[1]?.runtimeServerId).toBeUndefined();
  });

  test("forwards immutable personal selection and funding provenance", async () => {
    const insertCalls: Array<Record<string, unknown>> = [];
    const agg = createCostAggregator(mockUsageStore(insertCalls));

    agg.recordTokenUsage("session-1", "gpt-5", 100, 50, {
      sessionId: "session-1",
      providerAuthSelectionId: "selection-1",
      authSource: "user_subscription",
      fundingSource: "personal_subscription",
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(insertCalls[0]).toMatchObject({
      providerAuthSelectionId: "selection-1",
      authSource: "user_subscription",
      fundingSource: "personal_subscription",
    });
  });
});
