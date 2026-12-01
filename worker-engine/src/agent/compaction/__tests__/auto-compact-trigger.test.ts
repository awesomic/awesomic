import { describe, expect, test } from "bun:test";
import { OPENCODE_KIMI_K3_CONTEXT_WINDOW_TOKENS } from "../../model-ids.ts";
import { AGENT_MODELS_BY_PROVIDER } from "../../turn-start.ts";
import {
  autoCompactThresholdTokens,
  CONTEXT_WINDOW_TOKENS_BY_MODEL,
  contextWindowTokensForModel,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  shouldAutoCompact,
} from "../auto-compact-trigger.ts";

const EXPECTED_CONTEXT_WINDOWS = {
  "gpt-6-astra": 1_050_000,
  "gpt-5.5": 1_050_000,
  "gpt-6.1-sol": 1_050_000,
  "gpt-6.1-terra": 1_050_000,
  "gpt-6-luna": 1_050_000,
  "gpt-5.6-sol": 1_050_000,
  "gpt-5.6-terra": 1_050_000,
  "gpt-5.6-luna": 1_050_000,
  "gpt-5.3-codex": 400_000,
  "z-ai/glm-5.3": 1_048_576,
  "z-ai/glm-5.2": 1_000_000,
  "moonshotai/kimi-k3": OPENCODE_KIMI_K3_CONTEXT_WINDOW_TOKENS,
  "claude-fable-5-2": 1_000_000,
  "claude-fable-5-1": 1_000_000,
  "claude-fable-5": 1_000_000,
  "claude-opus-5-5": 1_000_000,
  "claude-opus-5": 1_000_000,
  "claude-opus-4-8[1m]": 1_000_000,
  "claude-sonnet-5-5": 1_000_000,
  "claude-sonnet-5": 1_000_000,
  "claude-sonnet-4-6": 1_000_000,
  "claude-haiku-5-5": 1_000_000,
  "claude-haiku-4-5": 200_000,
  "cursor/composer-2.5": 200_000,
  "cursor/claude-opus-4-8-high": 1_000_000,
  "cursor/claude-opus-5-high": 1_000_000,
  "cursor/claude-fable-5-high": 1_000_000,
  "cursor/claude-sonnet-5-high": 1_000_000,
  "cursor/gpt-5.5-high": 1_050_000,
  "cursor/gpt-5.6-sol-high": 1_050_000,
  "cursor/gpt-5.6-terra-high": 1_050_000,
  "cursor/gpt-5.6-luna-high": 1_050_000,
  "cursor/gpt-5.3-codex": 400_000,
  "cursor/glm-5.2-high": 1_000_000,
  "cursor/kimi-k3-high": OPENCODE_KIMI_K3_CONTEXT_WINDOW_TOKENS,
  "cursor/gemini-3.7-flash-high": 1_048_576,
  "cursor/gemini-3.8-flash-high": 1_048_576,
  "cursor/gemini-3.1-pro": 1_000_000,
  "cursor/cursor-grok-4.6-high": 500_000,
  "cursor/grok-4.7-high": 256_000,
  "cursor/glm-5.2-max": 1_000_000,
} as const;

describe("model context windows", () => {
  test("registry is exhaustive for every canonical provider model id", () => {
    const canonicalIds = Object.values(AGENT_MODELS_BY_PROVIDER).flat().toSorted();
    expect(Object.keys(CONTEXT_WINDOW_TOKENS_BY_MODEL).toSorted()).toEqual(canonicalIds);
  });

  test("every model has its documented literal context window", () => {
    expect(CONTEXT_WINDOW_TOKENS_BY_MODEL).toEqual(EXPECTED_CONTEXT_WINDOWS);
    for (const [model, windowTokens] of Object.entries(EXPECTED_CONTEXT_WINDOWS)) {
      expect(contextWindowTokensForModel(model)).toBe(windowTokens);
    }
  });

  test("unknown future models use the conservative fallback", () => {
    expect(DEFAULT_CONTEXT_WINDOW_TOKENS).toBe(200_000);
    expect(contextWindowTokensForModel("future/provider-model")).toBe(DEFAULT_CONTEXT_WINDOW_TOKENS);
  });
});

describe("autoCompactThresholdTokens", () => {
  test("rounds the model window times the configured fraction", () => {
    expect(autoCompactThresholdTokens("gpt-5.5", 0.9)).toBe(945_000);
    expect(autoCompactThresholdTokens("claude-haiku-4-5", 0.333_333)).toBe(66_667);
    expect(autoCompactThresholdTokens("future/model", 0.9)).toBe(180_000);
  });

  test("fraction zero disables auto-compaction", () => {
    expect(autoCompactThresholdTokens("gpt-5.5", 0)).toBe(0);
  });

  // Regression: Production compacted a ~1M-window session around 51.2k because
  // a stale AGENT_AUTO_COMPACT_TOKENS=51200 capped the model-aware threshold.
  // The threshold must derive from the model window alone: at the default 0.9
  // fraction a 1M-window model must never fall anywhere near the retired cap.
  test("a 1M-window model is never capped near the retired 51.2k absolute cap", () => {
    expect(autoCompactThresholdTokens("claude-fable-5", 0.9)).toBe(900_000);
    expect(shouldAutoCompact(51_200, autoCompactThresholdTokens("claude-fable-5", 0.9))).toBe(false);
  });

  test("every provider family derives its threshold from its own model window", () => {
    expect(autoCompactThresholdTokens("claude-opus-5", 0.9)).toBe(900_000); // claude
    expect(autoCompactThresholdTokens("gpt-5.6-terra", 0.9)).toBe(945_000); // codex
    expect(autoCompactThresholdTokens("z-ai/glm-5.2", 0.9)).toBe(900_000); // opencode
    expect(autoCompactThresholdTokens("cursor/gemini-3.1-pro", 0.9)).toBe(900_000); // cursor
    expect(autoCompactThresholdTokens("cursor/composer-2.5", 0.9)).toBe(180_000); // cursor small-window
  });
});

describe("shouldAutoCompact", () => {
  test("threshold of 0 (or less) disables auto-compaction", () => {
    expect(shouldAutoCompact(1_000_000, 0)).toBe(false);
    expect(shouldAutoCompact(1_000_000, -1)).toBe(false);
  });

  test("fires only once the context-token count reaches the threshold", () => {
    expect(shouldAutoCompact(299_999, 300_000)).toBe(false);
    expect(shouldAutoCompact(300_000, 300_000)).toBe(true);
    expect(shouldAutoCompact(450_000, 300_000)).toBe(true);
  });
});
