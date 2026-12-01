import { describe, expect, test } from "bun:test";
import { DEFAULT_MODEL_BY_PROVIDER } from "../default-models.ts";
import {
  assertExecutionProfileSupported,
  modelForExecutionProfile,
  RestrictedExecutionProfileUnavailableError,
} from "../execution-profile.ts";

describe("Human briefing execution profile", () => {
  test("admits only the provider with a proven exhaustive native deny boundary", () => {
    expect(() => assertExecutionProfileSupported("claude", "human_briefing")).not.toThrow();
  });

  test("fails closed for every unproven native CLI", () => {
    for (const provider of ["codex", "cursor", "opencode"] as const) {
      expect(() => assertExecutionProfileSupported(provider, "human_briefing")).toThrow(
        RestrictedExecutionProfileUnavailableError,
      );
    }
  });

  test("does not change ordinary Agent admission", () => {
    for (const provider of ["claude", "codex", "cursor", "opencode"] as const) {
      expect(() => assertExecutionProfileSupported(provider, "task_execution")).not.toThrow();
    }
  });

  test("pins Talent briefs to Claude Haiku even when the UI sends another Claude model", () => {
    expect(modelForExecutionProfile("human_briefing", "claude-opus-5-5")).toBe("claude-haiku-5-5");
  });

  test("keeps an ordinary Claude session on its provider default", () => {
    expect(modelForExecutionProfile("task_execution", undefined)).toBeUndefined();
    expect(DEFAULT_MODEL_BY_PROVIDER.claude).toBe("claude-sonnet-5-5");
  });
});
