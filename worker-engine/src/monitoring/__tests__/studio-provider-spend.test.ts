import { afterEach, describe, expect, test } from "bun:test";
import { bindStudioProviderSpendLedger, recordStudioProviderSpend } from "../studio-provider-spend.ts";

const USAGE = { input_tokens: 1_000_000, output_tokens: 100_000 };

function pool(fail = false) {
  const calls: unknown[][] = [];
  return {
    calls,
    pool: {
      async query(_sql: string, params: unknown[]) {
        calls.push(params);
        if (fail) throw new Error("ledger unavailable");
        return { rows: [] };
      },
    } as never,
  };
}

afterEach(() => bindStudioProviderSpendLedger(null));

describe("recordStudioProviderSpend", () => {
  test("records the lane, source and priced cost of a Studio-key call", async () => {
    const ledger = pool();
    bindStudioProviderSpendLedger(ledger.pool);
    await recordStudioProviderSpend({ source: "chat_title", model: "claude-haiku-4-5-20251001", usage: USAGE });
    await recordStudioProviderSpend({ source: "compaction", model: "gpt-5.5", usage: USAGE });
    expect(ledger.calls.map(([provider, source]) => [provider, source])).toEqual([
      ["claude", "chat_title"],
      ["codex", "compaction"],
    ]);
    expect(Number(ledger.calls[0]?.[2])).toBeGreaterThan(0);
  });

  test("records nothing without a bound ledger, without usage, or for another provider", async () => {
    await recordStudioProviderSpend({ source: "chat_recap", model: "claude-haiku-4-5-20251001", usage: USAGE });
    const ledger = pool();
    bindStudioProviderSpendLedger(ledger.pool);
    await recordStudioProviderSpend({ source: "chat_recap", model: "claude-haiku-4-5-20251001", usage: undefined });
    await recordStudioProviderSpend({ source: "chat_recap", model: "cursor/gemini-3.7-flash-high", usage: USAGE });
    await recordStudioProviderSpend({ source: "chat_recap", model: "claude-haiku-4-5-20251001", usage: {} });
    expect(ledger.calls).toEqual([]);
  });

  test("a ledger failure never reaches the call", async () => {
    bindStudioProviderSpendLedger(pool(true).pool);
    await expect(
      recordStudioProviderSpend({ source: "video_review", model: "claude-sonnet-4-6", usage: USAGE }),
    ).resolves.toBeUndefined();
  });
});
