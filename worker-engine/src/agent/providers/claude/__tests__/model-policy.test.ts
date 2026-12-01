import { describe, expect, test } from "bun:test";
import { supportsClaudeEffortModel } from "../model-policy.ts";

describe("supportsClaudeEffortModel", () => {
  test.each([
    ["claude-fable-5-1", true],
    ["claude-opus-5-5", true],
    ["claude-opus-4-8[1m]", true],
    ["claude-sonnet-5-5", true],
    ["claude-haiku-5-5", true],
    ["claude-sonnet-5", false],
    ["claude-sonnet-4-6", false],
    ["claude-haiku-4-5", false],
    ["claude-haiku-4-5-20251001", false],
  ] as const)("catalog row %s → %s", (model, expected) => {
    expect(supportsClaudeEffortModel(model)).toBe(expected);
  });

  test("an id the catalog does not know keeps the Opus/Fable family rule", () => {
    expect(supportsClaudeEffortModel("claude-opus-4-7")).toBe(true);
    expect(supportsClaudeEffortModel("claude-sonnet-4-5")).toBe(false);
    expect(supportsClaudeEffortModel(undefined)).toBe(false);
  });
});
