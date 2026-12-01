import { describe, expect, test } from "bun:test";
import { appendUsageDelta, createUsageAccumulator, resolveUsage } from "../usage-accumulator.ts";

describe("usage accumulator", () => {
  test("sums complete provider-reported costs across usage deltas", () => {
    const accumulator = createUsageAccumulator();
    appendUsageDelta(accumulator, { inputTokens: 100, outputTokens: 10 }, 0.0074304, "step-1");
    appendUsageDelta(accumulator, { inputTokens: 200, outputTokens: 20 }, 0.002, "step-2");

    expect(resolveUsage(accumulator)).toEqual({
      inputTokens: 300,
      outputTokens: 30,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      reasoningTokens: 0,
      costUsd: 0.0094304,
    });
  });

  test("does not use a partial provider cost when one accepted delta lacks it", () => {
    const accumulator = createUsageAccumulator();
    appendUsageDelta(accumulator, { inputTokens: 100, outputTokens: 10 }, 0.01, "step-1");
    appendUsageDelta(accumulator, { inputTokens: 200, outputTokens: 20 }, undefined, "step-2");

    expect(resolveUsage(accumulator).costUsd).toBeUndefined();
  });

  test("keeps the summed delta cost when a terminal event under-reports the turn", () => {
    const accumulator = createUsageAccumulator();
    appendUsageDelta(accumulator, { inputTokens: 100, outputTokens: 10 }, 0.01, "step-1");
    appendUsageDelta(accumulator, { inputTokens: 200, outputTokens: 20 }, 0.02, "step-2");

    expect(resolveUsage(accumulator, { inputTokens: 200, outputTokens: 20 }, 0.02).costUsd).toBe(0.03);
  });

  test("dedupes a repeated provider step by its stable id", () => {
    const accumulator = createUsageAccumulator();
    expect(appendUsageDelta(accumulator, { inputTokens: 100, outputTokens: 10 }, 0.01, "step-1").accepted).toBe(true);
    expect(appendUsageDelta(accumulator, { inputTokens: 100, outputTokens: 10 }, 0.01, "step-1").accepted).toBe(false);
    expect(resolveUsage(accumulator).costUsd).toBe(0.01);
  });
});
