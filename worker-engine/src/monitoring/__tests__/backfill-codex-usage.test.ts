import { describe, expect, test } from "bun:test";
import { type CodexUsageRow, computeCodexBackfill } from "../backfill-codex-usage.ts";

function row(over: Partial<CodexUsageRow> & Pick<CodexUsageRow, "id" | "sessionKey">): CodexUsageRow {
  return {
    model: "gpt-5.5",
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    costUsd: 0,
    ...over,
  };
}

describe("computeCodexBackfill", () => {
  test("collapses a cumulative session into per-turn deltas (sum preserved)", () => {
    // gpt-5.5: input $5, cached $0.50, output $30 per MTok.
    const rows: CodexUsageRow[] = [
      row({
        id: "a",
        sessionKey: "s1",
        inputTokens: 100_000,
        cacheReadInputTokens: 200_000,
        outputTokens: 10_000,
        costUsd: 1.0,
      }),
      row({
        id: "b",
        sessionKey: "s1",
        inputTokens: 260_000,
        cacheReadInputTokens: 520_000,
        outputTokens: 28_000,
        costUsd: 2.0,
      }),
      row({
        id: "c",
        sessionKey: "s1",
        inputTokens: 400_000,
        cacheReadInputTokens: 900_000,
        outputTokens: 40_000,
        costUsd: 3.0,
      }),
    ];
    const res = computeCodexBackfill(rows);

    expect(res.rowsProcessed).toBe(3);
    expect(res.sessions).toBe(1);
    // First row keeps full usage; later rows become increments.
    expect(res.updates[0]).toMatchObject({
      id: "a",
      inputTokens: 100_000,
      cacheReadInputTokens: 200_000,
      outputTokens: 10_000,
    });
    expect(res.updates[1]).toMatchObject({
      id: "b",
      inputTokens: 160_000,
      cacheReadInputTokens: 320_000,
      outputTokens: 18_000,
    });
    expect(res.updates[2]).toMatchObject({
      id: "c",
      inputTokens: 140_000,
      cacheReadInputTokens: 380_000,
      outputTokens: 12_000,
    });

    // Summed delta tokens == the final cumulative (the true session total).
    const sum = (k: keyof (typeof res.updates)[number]) => res.updates.reduce((a, u) => a + (u[k] as number), 0);
    expect(sum("inputTokens")).toBe(400_000);
    expect(sum("cacheReadInputTokens")).toBe(900_000);
    expect(sum("outputTokens")).toBe(40_000);

    // New cost == pricing the final cumulative once (input 0.4×5 + cache 0.9×0.5 + out 0.04×30).
    expect(res.newCostUsd).toBeCloseTo(0.4 * 5 + 0.9 * 0.5 + 0.04 * 30, 6);
    // Over-count corrected downward: old summed > new.
    expect(res.oldCostUsd).toBe(6.0);
    expect(res.newCostUsd).toBeLessThan(res.oldCostUsd);
  });

  test("resets the running baseline at each session boundary", () => {
    const rows: CodexUsageRow[] = [
      row({ id: "a", sessionKey: "s1", inputTokens: 500_000, costUsd: 9 }),
      row({ id: "b", sessionKey: "s2", inputTokens: 30_000, costUsd: 9 }),
      row({ id: "c", sessionKey: "s2", inputTokens: 80_000, costUsd: 9 }),
    ];
    const res = computeCodexBackfill(rows);
    expect(res.sessions).toBe(2);
    expect(res.updates[0]!.inputTokens).toBe(500_000); // first of s1
    expect(res.updates[1]!.inputTokens).toBe(30_000); // first of s2 → full
    expect(res.updates[2]!.inputTokens).toBe(50_000); // s2 increment
  });
});
