import { describe, expect, mock, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { createRuntimeLlmUsageRecorder } from "../runtime-llm-usage-recorder.ts";

function createPool() {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const pool = {
    query: mock(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      return { rows: [], rowCount: 1 };
    }),
  } as unknown as PgPool;
  return { pool, calls };
}

const CTX = {
  tokenId: "11111111-1111-4111-8111-111111111111",
  serverId: "22222222-2222-4222-8222-222222222222",
  teamId: "33333333-3333-4333-8333-333333333333",
  sessionId: "44444444-4444-4444-8444-444444444444",
};

describe("createRuntimeLlmUsageRecorder", () => {
  test("inserts an observation row with a pricing-table cost estimate", async () => {
    const { pool, calls } = createPool();
    const record = createRuntimeLlmUsageRecorder(pool);

    record(CTX, "anthropic", {
      model: "claude-fable-5",
      inputTokens: 100,
      outputTokens: 50,
      cacheCreationInputTokens: 10,
      cacheReadInputTokens: 20,
      providerCostUsd: undefined,
    });
    await Bun.sleep(1);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("INSERT INTO runtime_llm_usage");
    const params = calls[0]?.params as unknown[];
    expect(params).toContain(CTX.tokenId);
    expect(params).toContain(CTX.serverId);
    expect(params).toContain(CTX.teamId);
    expect(params).toContain(CTX.sessionId);
    expect(params).toContain("anthropic");
    expect(params).toContain("claude-fable-5");
    // Local estimate must be a positive number (pricing table never returns $0).
    const cost = params.find((p) => typeof p === "number" && p > 0 && p < 1);
    expect(cost).toBeDefined();
  });

  test("carries the provider-reported cost when present and a NULL session for heartbeat-scoped tokens", async () => {
    const { pool, calls } = createPool();
    const record = createRuntimeLlmUsageRecorder(pool);

    record({ ...CTX, sessionId: null }, "openrouter", {
      model: "z-ai/glm-5.2",
      inputTokens: 5,
      outputTokens: 2,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      providerCostUsd: 0.0042,
    });
    await Bun.sleep(1);

    const params = calls[0]?.params as unknown[];
    expect(params).toContain(0.0042);
    expect(params).toContain(null);
  });

  test("a failing insert is swallowed (observation must never throw into the proxy)", async () => {
    const pool = {
      query: mock(async () => {
        throw new Error("db down");
      }),
    } as unknown as PgPool;
    const record = createRuntimeLlmUsageRecorder(pool);

    expect(() =>
      record(CTX, "openai", {
        model: "gpt-5.5",
        inputTokens: 1,
        outputTokens: 1,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
        providerCostUsd: undefined,
      }),
    ).not.toThrow();
    await Bun.sleep(1);
  });
});
