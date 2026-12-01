import { describe, expect, test } from "bun:test";
import { claudeTurnUsage, mergeTurnUsageSnapshots } from "../agent-turn-usage.ts";

describe("mergeTurnUsageSnapshots", () => {
  test("returns null when neither turn reports usage", () => {
    expect(mergeTurnUsageSnapshots(null, undefined)).toBeNull();
  });

  test("sums finite non-negative metrics and prefers the current model", () => {
    expect(
      mergeTurnUsageSnapshots(
        { model: "claude/previous", inputTokens: 100, outputTokens: 20, costUsd: 0.1 },
        { model: "claude/current", inputTokens: 40, outputTokens: 5, costUsd: 0.04 },
      ),
    ).toEqual({
      model: "claude/current",
      inputTokens: 140,
      outputTokens: 25,
      costUsd: 0.14,
    });
  });

  test("ignores negative and non-finite metrics without inventing zeroes", () => {
    expect(
      mergeTurnUsageSnapshots(
        { model: "codex/thread", inputTokens: -1, outputTokens: Number.NaN, costUsd: 0.2 },
        { inputTokens: Number.POSITIVE_INFINITY, outputTokens: 7, costUsd: -0.1 },
      ),
    ).toEqual({
      model: "codex/thread",
      outputTokens: 7,
      costUsd: 0.2,
    });
  });
});

describe("claudeTurnUsage", () => {
  const delta = {
    inputTokens: 100,
    outputTokens: 10,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 50,
    costUsd: 0.2,
  };

  test("keeps the running-total diff and its cost when no stream count exceeds it", () => {
    expect(claudeTurnUsage(delta, undefined)).toBe(delta);
    expect(claudeTurnUsage(delta, { inputTokens: 90, outputTokens: 10 })).toEqual(delta);
  });

  test("takes the larger stream count per field and drops the cost for repricing", () => {
    expect(claudeTurnUsage(delta, { inputTokens: 120, cacheReadInputTokens: 10 })).toEqual({
      inputTokens: 120,
      outputTokens: 10,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 50,
      costUsd: undefined,
    });
  });
});
