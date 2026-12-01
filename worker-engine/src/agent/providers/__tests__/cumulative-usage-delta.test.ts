import { describe, expect, test } from "bun:test";
import { cumulativeTurnDelta, reportsCumulativeUsage } from "../cumulative-usage-delta.ts";

const THREAD = "thread-aaa";

describe("cumulativeTurnDelta — Codex thread totals", () => {
  test("first turn (no prior cumulative) bills the full current usage", () => {
    const { delta, next } = cumulativeTurnDelta(
      null,
      { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 50, cacheCreationInputTokens: 5 },
      THREAD,
    );
    expect(delta).toEqual({
      inputTokens: 100,
      outputTokens: 10,
      cacheReadInputTokens: 50,
      cacheCreationInputTokens: 5,
      costUsd: undefined,
    });
    expect(next).toEqual({
      providerSessionId: THREAD,
      inputTokens: 100,
      outputTokens: 10,
      cacheReadInputTokens: 50,
      cacheCreationInputTokens: 5,
    });
  });

  test("subsequent turn on the same thread bills only the per-turn increment", () => {
    const prev = {
      providerSessionId: THREAD,
      inputTokens: 100,
      outputTokens: 10,
      cacheReadInputTokens: 50,
      cacheCreationInputTokens: 5,
    };
    const { delta, next } = cumulativeTurnDelta(
      prev,
      { inputTokens: 260, outputTokens: 28, cacheReadInputTokens: 520, cacheCreationInputTokens: 5 },
      THREAD,
    );
    // Codex reports CUMULATIVE thread totals; the per-turn cost is the difference.
    expect(delta).toEqual({
      inputTokens: 160,
      outputTokens: 18,
      cacheReadInputTokens: 470,
      cacheCreationInputTokens: 0,
      costUsd: undefined,
    });
    expect(next.inputTokens).toBe(260);
    expect(next.cacheReadInputTokens).toBe(520);
  });

  test("a new thread (different providerSessionId) resets — bills the full current usage", () => {
    const prev = {
      providerSessionId: "old-thread",
      inputTokens: 1000,
      outputTokens: 100,
      cacheReadInputTokens: 5000,
      cacheCreationInputTokens: 10,
    };
    const { delta } = cumulativeTurnDelta(
      prev,
      { inputTokens: 80, outputTokens: 8, cacheReadInputTokens: 40, cacheCreationInputTokens: 2 },
      "fresh-thread",
    );
    expect(delta).toEqual({
      inputTokens: 80,
      outputTokens: 8,
      cacheReadInputTokens: 40,
      cacheCreationInputTokens: 2,
      costUsd: undefined,
    });
  });

  test("a cumulative drop on the same thread (restart/compaction) resets to full current", () => {
    const prev = {
      providerSessionId: THREAD,
      inputTokens: 1000,
      outputTokens: 100,
      cacheReadInputTokens: 5000,
      cacheCreationInputTokens: 10,
    };
    const { delta } = cumulativeTurnDelta(
      prev,
      { inputTokens: 120, outputTokens: 12, cacheReadInputTokens: 60, cacheCreationInputTokens: 3 },
      THREAD,
    );
    expect(delta).toEqual({
      inputTokens: 120,
      outputTokens: 12,
      cacheReadInputTokens: 60,
      cacheCreationInputTokens: 3,
      costUsd: undefined,
    });
  });

  test("pure cache-hit turn (input unchanged) still bills the cache-read increment", () => {
    const prev = {
      providerSessionId: THREAD,
      inputTokens: 200,
      outputTokens: 20,
      cacheReadInputTokens: 100,
      cacheCreationInputTokens: 5,
    };
    const { delta } = cumulativeTurnDelta(
      prev,
      { inputTokens: 200, outputTokens: 25, cacheReadInputTokens: 340, cacheCreationInputTokens: 5 },
      THREAD,
    );
    expect(delta).toEqual({
      inputTokens: 0,
      outputTokens: 5,
      cacheReadInputTokens: 240,
      cacheCreationInputTokens: 0,
      costUsd: undefined,
    });
  });

  test("malformed / non-object prior cumulative is treated as no prior (full current)", () => {
    const { delta } = cumulativeTurnDelta(
      "not-an-object",
      { inputTokens: 70, outputTokens: 7, cacheReadInputTokens: 30, cacheCreationInputTokens: 1 },
      THREAD,
    );
    expect(delta).toEqual({
      inputTokens: 70,
      outputTokens: 7,
      cacheReadInputTokens: 30,
      cacheCreationInputTokens: 1,
      costUsd: undefined,
    });
  });

  test("missing usage fields coerce to zero, never negative", () => {
    const { delta, next } = cumulativeTurnDelta(
      {
        providerSessionId: THREAD,
        inputTokens: 50,
        outputTokens: 5,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
      { inputTokens: 50 },
      THREAD,
    );
    expect(delta).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      costUsd: undefined,
    });
    expect(next.outputTokens).toBe(0);
  });
});

// Real result fields from three `claude -p --resume` turns of one session
// (CLI 2.1.296): `modelUsage` and `total_cost_usd` carry every earlier turn.
const CLAUDE_SESSION = "c69f5a91-1f2c-4d3d-bbe5-afaac19f5536";
const claudeTurn1 = {
  inputTokens: 1164,
  outputTokens: 366,
  cacheReadInputTokens: 11239,
  cacheCreationInputTokens: 32202,
  costUsd: 0.00685219,
};
const claudeTurn2 = {
  inputTokens: 1166,
  outputTokens: 370,
  cacheReadInputTokens: 54680,
  cacheCreationInputTokens: 32458,
  costUsd: 0.00734,
};

describe("cumulativeTurnDelta — resumed Claude session totals", () => {
  test("a resumed turn records only its own tokens and cost", () => {
    const first = cumulativeTurnDelta(null, claudeTurn1, CLAUDE_SESSION);
    const second = cumulativeTurnDelta(first.next, claudeTurn2, CLAUDE_SESSION);

    expect(first.delta).toEqual(claudeTurn1);
    expect(second.delta).toMatchObject({
      inputTokens: 2,
      outputTokens: 4,
      cacheReadInputTokens: 43441,
      cacheCreationInputTokens: 256,
    });
    expect(second.delta.costUsd).toBeCloseTo(0.00048781, 10);
    expect(second.next).toEqual({ providerSessionId: CLAUDE_SESSION, ...claudeTurn2 });
  });

  test("a fresh session after a failed resume records its full usage and cost", () => {
    const prior = cumulativeTurnDelta(null, claudeTurn2, CLAUDE_SESSION).next;
    const { delta } = cumulativeTurnDelta(prior, claudeTurn1, "fresh-session");
    expect(delta).toEqual(claudeTurn1);
  });

  test("a prior snapshot without cost leaves the turn cost to the rate table", () => {
    const { costUsd: _omitted, ...priorTokens } = claudeTurn1;
    const { delta } = cumulativeTurnDelta(
      { providerSessionId: CLAUDE_SESSION, ...priorTokens },
      claudeTurn2,
      CLAUDE_SESSION,
    );
    expect(delta.cacheReadInputTokens).toBe(43441);
    expect(delta.costUsd).toBeUndefined();
  });
});

describe("reportsCumulativeUsage", () => {
  test("names exactly the providers whose terminal usage is a running total", () => {
    expect(reportsCumulativeUsage("codex")).toBe(true);
    expect(reportsCumulativeUsage("claude")).toBe(true);
    expect(reportsCumulativeUsage("opencode")).toBe(false);
    expect(reportsCumulativeUsage("cursor")).toBe(false);
  });
});
