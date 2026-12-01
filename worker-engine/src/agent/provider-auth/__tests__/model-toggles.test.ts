import { describe, expect, test } from "bun:test";
import {
  DEFAULT_AGENT_MODEL_TOGGLES,
  isAgentModelEnabledForUser,
  isAgentProviderEnabledForUser,
  parseAgentModelToggles,
  parseStoredAgentModelToggles,
  providerForAgentModel,
} from "../model-toggles.ts";

describe("agent model toggles", () => {
  test("accepts a sparse known-provider and known-model map", () => {
    expect(
      parseAgentModelToggles({
        providers: { claude: false, codex: true },
        models: { "gpt-5.5": false, "claude-sonnet-5": true },
      }),
    ).toEqual({
      providers: { claude: false, codex: true },
      models: { "gpt-5.5": false, "claude-sonnet-5": true },
    });
  });

  test("accepts the JSON string form returned by legacy JSONB paths", () => {
    expect(parseStoredAgentModelToggles('{"providers":{"codex":false},"models":{}}')).toEqual({
      providers: { codex: false },
      models: {},
    });
    expect(() => parseAgentModelToggles('{"providers":{"codex":false},"models":{}}')).toThrow(
      "agent_model_toggles must be a JSON object",
    );
  });

  test("stored catalog drift drops removed ids while preserving strict shape and boolean validation", () => {
    expect(
      parseStoredAgentModelToggles({
        providers: { claude: false, removed_provider: true },
        models: { "claude-sonnet-5": false, "removed-model": true },
      }),
    ).toEqual({
      providers: { claude: false },
      models: { "claude-sonnet-5": false },
    });
    expect(() =>
      parseStoredAgentModelToggles({
        providers: { removed_provider: "off" },
        models: {},
      }),
    ).toThrow("agent_model_toggles.providers.removed_provider must be a boolean");
  });

  test("a stored off for a retired model keeps its successor off, as the picker shows it", () => {
    const stored = (models: Record<string, boolean>) => parseStoredAgentModelToggles({ providers: {}, models });
    // Fable 5 and Fable 5.1 were never offered together: whichever was saved speaks for Fable.
    expect(isAgentModelEnabledForUser(stored({ "claude-fable-5-1": false }), "claude", "claude-fable-5-2")).toBe(false);
    expect(isAgentModelEnabledForUser(stored({ "claude-fable-5": false }), "claude", "claude-fable-5-2")).toBe(false);
    expect(isAgentModelEnabledForUser(stored({}), "claude", "claude-fable-5-2")).toBe(true);
    expect(isAgentModelEnabledForUser(stored({ "gpt-5.6-terra": false }), "codex", "gpt-6.1-terra")).toBe(false);
    // A shared successor stays on while a predecessor offered beside the other was still on.
    expect(isAgentModelEnabledForUser(stored({ "gpt-5.5": false }), "codex", "gpt-6.1-sol")).toBe(true);
    expect(isAgentModelEnabledForUser(stored({ "gpt-5.5": false, "gpt-5.6-sol": false }), "codex", "gpt-6.1-sol")).toBe(
      false,
    );
    // Codex Spark off says nothing about GPT-6 Luna while GPT-5.6 Luna was on.
    expect(isAgentModelEnabledForUser(stored({ "gpt-5.3-codex": false }), "codex", "gpt-6-luna")).toBe(true);
    // Cursor stopped serving Gemini 3.7 Flash: switching it off keeps Gemini 3.8 Flash off,
    // the stored toggles are never rewritten, and the successor's off never reaches back.
    expect(
      isAgentModelEnabledForUser(
        stored({ "cursor/gemini-3.7-flash-high": false }),
        "cursor",
        "cursor/gemini-3.8-flash-high",
      ),
    ).toBe(false);
    expect(stored({ "cursor/gemini-3.7-flash-high": false }).models).toEqual({ "cursor/gemini-3.7-flash-high": false });
    expect(
      isAgentModelEnabledForUser(
        stored({ "cursor/gemini-3.8-flash-high": false }),
        "cursor",
        "cursor/gemini-3.7-flash-high",
      ),
    ).toBe(true);
  });

  test("rejects unknown top-level, provider, and model keys", () => {
    expect(() => parseAgentModelToggles({ providers: {}, models: {}, extra: true })).toThrow(
      "agent_model_toggles contains unknown field: extra",
    );
    expect(() => parseAgentModelToggles({ providers: { gemini: false }, models: {} })).toThrow(
      "agent_model_toggles contains unknown provider: gemini",
    );
    expect(() => parseAgentModelToggles({ providers: {}, models: { "future-model": false } })).toThrow(
      "agent_model_toggles contains unknown model: future-model",
    );
  });

  test("rejects malformed nested maps and non-boolean values", () => {
    for (const value of [
      null,
      [],
      {},
      { providers: [], models: {} },
      { providers: {}, models: null },
      { providers: { claude: "false" }, models: {} },
      { providers: {}, models: { "gpt-5.5": 0 } },
    ]) {
      expect(() => parseAgentModelToggles(value)).toThrow();
    }
  });

  test("missing provider and model entries mean enabled", () => {
    const toggles = parseAgentModelToggles(DEFAULT_AGENT_MODEL_TOGGLES);
    expect(isAgentProviderEnabledForUser(toggles, "claude")).toBe(true);
    expect(isAgentModelEnabledForUser(toggles, "claude", "claude-sonnet-5")).toBe(true);
  });

  test("a provider disable wins over a model enable", () => {
    const toggles = parseAgentModelToggles({
      providers: { claude: false },
      models: { "claude-sonnet-5": true },
    });
    expect(isAgentProviderEnabledForUser(toggles, "claude")).toBe(false);
    expect(isAgentModelEnabledForUser(toggles, "claude", "claude-sonnet-5")).toBe(false);
  });

  test("rejects an unknown or provider-mismatched model at the eligibility helper", () => {
    const toggles = parseAgentModelToggles(DEFAULT_AGENT_MODEL_TOGGLES);
    expect(isAgentModelEnabledForUser(toggles, "claude", "gpt-5.5")).toBe(false);
    expect(isAgentModelEnabledForUser(toggles, "codex", "future-model")).toBe(false);
  });

  test("derives the provider only for a known model", () => {
    expect(providerForAgentModel("gpt-5.5")).toBe("codex");
    expect(providerForAgentModel("future-model")).toBeNull();
  });
});
