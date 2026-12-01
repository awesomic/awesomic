import { describe, expect, test } from "bun:test";
import {
  providerSessionModelFromOptions,
  shouldResetClaudeProviderSession,
} from "../claude-provider-session-policy.ts";

describe("Claude provider-session model policy", () => {
  test("reads only the named provider-session model option", () => {
    expect(providerSessionModelFromOptions({ studio_provider_session_model: "claude-fable-5-1" })).toBe(
      "claude-fable-5-1",
    );
    expect(providerSessionModelFromOptions({ studio_provider_session_model: 51 })).toBeNull();
    expect(providerSessionModelFromOptions('{"studio_provider_session_model":"claude-fable-5-1"}')).toBe(
      "claude-fable-5-1",
    );
    expect(providerSessionModelFromOptions("{malformed-json")).toBeNull();
    expect(providerSessionModelFromOptions(null)).toBeNull();
  });

  test.each([
    [true, "claude-fable-5"],
    [true, "claude-opus-5"],
    [true, "claude-opus-4-8"],
    [true, "claude-opus-4-8[1m]"],
    [true, "claude-sonnet-5"],
    [true, "claude-sonnet-4-6"],
    [true, "claude-haiku-4-5"],
    [true, "claude-opus-5-5"],
    [true, "claude-sonnet-5-5"],
    [true, "claude-haiku-5-5"],
    [false, "claude-fable-5-1"],
    [false, "claude-fable-5-2"],
    [false, null],
  ] as const)("returns %s for a Fable 5.1 thread switching to %s", (expected, nextModel) => {
    expect(
      shouldResetClaudeProviderSession({
        provider: "claude",
        providerSessionModel: "claude-fable-5-1",
        nextModel,
      }),
    ).toBe(expected);
  });

  test.each([
    [true, "claude-opus-5"],
    [true, "claude-opus-4-8"],
    [true, "claude-opus-4-8[1m]"],
    [true, "claude-sonnet-5"],
    [true, "claude-haiku-4-5"],
    [true, "claude-fable-5"],
    [true, "claude-sonnet-5-5"],
    [true, "claude-haiku-5-5"],
    [false, "claude-fable-5-1"],
    [false, "claude-opus-5-5"],
    [false, "claude-opus-5-6"],
    [false, null],
  ] as const)("returns %s for an Opus 5.5 thread switching to %s", (expected, nextModel) => {
    expect(
      shouldResetClaudeProviderSession({
        provider: "claude",
        providerSessionModel: "claude-opus-5-5",
        nextModel,
      }),
    ).toBe(expected);
  });

  test("resets a Fable 5 thread only for Opus 5.5 and Sonnet 5.5, which read no Fable thinking", () => {
    for (const [nextModel, expected] of [
      ["claude-opus-5-5", true],
      ["claude-sonnet-5-5", true],
      ["claude-opus-5", false],
      ["claude-fable-5-1", false],
    ] as const) {
      expect(
        shouldResetClaudeProviderSession({ provider: "claude", providerSessionModel: "claude-fable-5", nextModel }),
      ).toBe(expected);
    }
  });

  test("keeps continuity when an older thread moves onto Opus 5.5", () => {
    for (const providerSessionModel of ["claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5"]) {
      expect(
        shouldResetClaudeProviderSession({ provider: "claude", providerSessionModel, nextModel: "claude-opus-5-5" }),
      ).toBe(false);
    }
  });

  test.each([
    [true, "claude-sonnet-5"],
    [true, "claude-haiku-4-5"],
    [true, "claude-opus-5"],
    [true, "claude-fable-5-1"],
    [true, "claude-haiku-5-5"],
    [false, "claude-opus-5-5"],
    [false, "claude-sonnet-5-5"],
    [false, null],
  ] as const)("returns %s for a Sonnet 5.5 thread switching to %s (only Opus 5.5 reads it)", (expected, nextModel) => {
    expect(
      shouldResetClaudeProviderSession({ provider: "claude", providerSessionModel: "claude-sonnet-5-5", nextModel }),
    ).toBe(expected);
  });

  test("a Haiku 5.5 thread starts fresh on any other current Claude model", () => {
    for (const [nextModel, expected] of [
      ["claude-sonnet-5-5", true],
      ["claude-opus-5-5", true],
      ["claude-fable-5-1", true],
      ["claude-haiku-4-5", true],
      ["claude-haiku-5-5", false],
    ] as const) {
      expect(
        shouldResetClaudeProviderSession({ provider: "claude", providerSessionModel: "claude-haiku-5-5", nextModel }),
      ).toBe(expected);
    }
  });

  test("Sonnet 5.5 reads Sonnet 5, Opus 4.8 and Haiku 4.5 threads but not Opus 5", () => {
    for (const [providerSessionModel, expected] of [
      ["claude-sonnet-5", false],
      ["claude-opus-4-8", false],
      ["claude-haiku-4-5", false],
      ["claude-opus-5", true],
    ] as const) {
      expect(
        shouldResetClaudeProviderSession({ provider: "claude", providerSessionModel, nextModel: "claude-sonnet-5-5" }),
      ).toBe(expected);
    }
  });

  test("a Fable 5.2 thread starts fresh on every other Claude model, which read none of its thinking", () => {
    for (const [nextModel, expected] of [
      ["claude-fable-5-1", true],
      ["claude-fable-5", true],
      ["claude-opus-5-5", true],
      ["claude-sonnet-5-5", true],
      ["claude-haiku-5-5", true],
      ["claude-opus-4-8[1m]", true],
      ["claude-fable-5-2", false],
    ] as const) {
      expect(
        shouldResetClaudeProviderSession({ provider: "claude", providerSessionModel: "claude-fable-5-2", nextModel }),
      ).toBe(expected);
    }
  });

  test("every Claude thread keeps continuity on Fable 5.2, which reads all their thinking", () => {
    for (const providerSessionModel of [
      "claude-fable-5-1",
      "claude-fable-5",
      "claude-opus-5-5",
      "claude-opus-5",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "claude-haiku-4-5",
    ]) {
      expect(
        shouldResetClaudeProviderSession({ provider: "claude", providerSessionModel, nextModel: "claude-fable-5-2" }),
      ).toBe(false);
    }
  });

  test("preserves older-to-5.1 and non-Claude continuity", () => {
    expect(
      shouldResetClaudeProviderSession({
        provider: "claude",
        providerSessionModel: "claude-fable-5",
        nextModel: "claude-fable-5-1",
      }),
    ).toBe(false);
    expect(
      shouldResetClaudeProviderSession({
        provider: "codex",
        providerSessionModel: "claude-fable-5-1",
        nextModel: "claude-sonnet-5",
      }),
    ).toBe(false);
  });
});
