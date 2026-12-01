import { describe, expect, it } from "bun:test";
import {
  agentModelPickerGroups,
  DEFAULT_AGENT_MODEL_TOGGLES,
  enabledAgentModelOptions,
  hasEnabledAgentModel,
  isAgentModelEnabled,
  normalizeAgentModelToggles,
  resolveEnabledAgentModel,
  togglesWithModel,
  togglesWithProvider,
} from "../agent-model-toggles";
import { AGENT_MODEL_OPTIONS } from "../agent-models";

describe("agent model toggles", () => {
  it("enables every catalog model by default", () => {
    for (const option of AGENT_MODEL_OPTIONS) {
      expect(isAgentModelEnabled(DEFAULT_AGENT_MODEL_TOGGLES, option.id)).toBe(true);
    }
    expect(enabledAgentModelOptions(DEFAULT_AGENT_MODEL_TOGGLES).map((option) => option.id)).toEqual(
      AGENT_MODEL_OPTIONS.map((option) => option.id),
    );
  });

  it("treats a model id absent from persisted toggles as enabled", () => {
    // A future catalog addition must not be hidden by stale persisted records.
    const toggles = normalizeAgentModelToggles({ providers: {}, models: {} });
    expect(isAgentModelEnabled(toggles, "claude-fable-5-2")).toBe(true);
    expect(isAgentModelEnabled({ ...toggles, models: {} }, "claude-fable-5-2")).toBe(true);
  });

  it("disables a model when its provider is off, without touching per-model flags", () => {
    const toggles = togglesWithProvider(DEFAULT_AGENT_MODEL_TOGGLES, "codex", false);
    expect(isAgentModelEnabled(toggles, "gpt-6.1-sol")).toBe(false);
    expect(isAgentModelEnabled(toggles, "gpt-6-luna")).toBe(false);
    expect(isAgentModelEnabled(toggles, "claude-fable-5-2")).toBe(true);
    // Re-enabling the provider restores each model's own remembered flag.
    const withModelOff = togglesWithModel(toggles, "gpt-6-luna", false);
    const restored = togglesWithProvider(withModelOff, "codex", true);
    expect(isAgentModelEnabled(restored, "gpt-6.1-sol")).toBe(true);
    expect(isAgentModelEnabled(restored, "gpt-6-luna")).toBe(false);
  });

  it("filters the picker options to enabled models only", () => {
    const toggles = togglesWithModel(DEFAULT_AGENT_MODEL_TOGGLES, "claude-fable-5-2", false);
    const ids = enabledAgentModelOptions(toggles).map((option) => option.id);
    expect(ids).not.toContain("claude-fable-5-2");
    expect(ids).toHaveLength(AGENT_MODEL_OPTIONS.length - 1);
  });

  it("resolves a disabled preferred model to the provider default, then first enabled", () => {
    const fableOff = togglesWithModel(DEFAULT_AGENT_MODEL_TOGGLES, "claude-fable-5-2", false);
    expect(resolveEnabledAgentModel(fableOff, "claude-fable-5-2")).toBe("claude-sonnet-5-5");
    expect(resolveEnabledAgentModel(fableOff, "gpt-6.1-sol")).toBe("gpt-6.1-sol");

    const claudeOff = togglesWithProvider(DEFAULT_AGENT_MODEL_TOGGLES, "claude", false);
    expect(resolveEnabledAgentModel(claudeOff, "claude-sonnet-5-5")).toBe("gpt-6.1-terra");

    // A cross-provider fallback lands on the next provider's DEFAULT in
    // canonical order (codex → opencode → claude).
    const codexOff = togglesWithProvider(DEFAULT_AGENT_MODEL_TOGGLES, "codex", false);

    // With OpenCode off too, the fallback is the Claude DEFAULT, never the
    // premium Fable model just because it sits first in the group.
    const codexAndOpencodeOff = togglesWithProvider(codexOff, "opencode", false);
    expect(resolveEnabledAgentModel(codexAndOpencodeOff, "gpt-6.1-sol")).toBe("claude-sonnet-5-5");

  });

  it("reports whether any model is still enabled", () => {
    expect(hasEnabledAgentModel(DEFAULT_AGENT_MODEL_TOGGLES)).toBe(true);
    let toggles = togglesWithProvider(DEFAULT_AGENT_MODEL_TOGGLES, "codex", false);
    expect(hasEnabledAgentModel(toggles)).toBe(true);
    toggles = togglesWithProvider(toggles, "claude", false);
    expect(hasEnabledAgentModel(toggles)).toBe(false);
  });

  it("repairs an all-disabled persisted state back to all-enabled at the boundary", () => {
    const raw = {
      providers: { claude: false, codex: false, opencode: false, cursor: false },
      models: {},
    };
    const toggles = normalizeAgentModelToggles(raw);
    expect(hasEnabledAgentModel(toggles)).toBe(true);
    expect(enabledAgentModelOptions(toggles)).toHaveLength(AGENT_MODEL_OPTIONS.length);
  });

  it("groups picker rows by provider and drops fully-hidden groups", () => {
    const groups = agentModelPickerGroups(DEFAULT_AGENT_MODEL_TOGGLES, "gpt-6.1-sol");
    expect(groups.map((group) => group.provider)).toEqual([
      "codex",
      "claude",
    ]);
    expect(groups.flatMap((group) => group.rows).map((row) => row.option.id)).toEqual(
      AGENT_MODEL_OPTIONS.map((option) => option.id),
    );

    const codexOff = togglesWithProvider(DEFAULT_AGENT_MODEL_TOGGLES, "codex", false);
    const withoutCodex = agentModelPickerGroups(codexOff, "claude-opus-4-8[1m]");
    expect(withoutCodex.map((group) => group.provider)).toEqual([
      "claude",
    ]);
  });

  it("pins a selected-but-disabled model into its group instead of losing the selection", () => {
    const fableOff = togglesWithModel(DEFAULT_AGENT_MODEL_TOGGLES, "claude-fable-5-2", false);

    const withoutSelection = agentModelPickerGroups(fableOff, "gpt-6.1-sol");
    expect(withoutSelection.flatMap((group) => group.rows).map((row) => row.option.id)).not.toContain(
      "claude-fable-5-2",
    );

    const withHiddenSelection = agentModelPickerGroups(fableOff, "claude-fable-5-2");
    const claudeGroup = withHiddenSelection.find((group) => group.provider === "claude");
    const pinned = claudeGroup?.rows.find((row) => row.option.id === "claude-fable-5-2");
    expect(pinned?.hiddenSelected).toBe(true);
    // Catalog order preserved: the pinned Fable row stays first in the Claude group.
    expect(claudeGroup?.rows[0]?.option.id).toBe("claude-fable-5-2");
  });

  it("hides models the team's owner forbids, and keeps every one when there is no allowlist", () => {
    const everything = agentModelPickerGroups(DEFAULT_AGENT_MODEL_TOGGLES, "gpt-6.1-sol", null);
    expect(everything.flatMap((group) => group.rows).map((row) => row.option.id)).toEqual(
      AGENT_MODEL_OPTIONS.map((option) => option.id),
    );

    const restricted = agentModelPickerGroups(DEFAULT_AGENT_MODEL_TOGGLES, "gpt-6.1-sol", ["gpt-6.1-sol"]);
    expect(restricted.map((group) => group.provider)).toEqual(["codex"]);
    expect(restricted.flatMap((group) => group.rows).map((row) => row.option.id)).toEqual(["gpt-6.1-sol"]);
  });

  it("drops a forbidden model even while it is selected, unlike a merely toggled-off one", () => {
    // A pinned row would invite the person to keep a selection the server will
    // refuse; a per-user toggle is a preference, so that one still pins.
    const groups = agentModelPickerGroups(DEFAULT_AGENT_MODEL_TOGGLES, "claude-fable-5-2", ["gpt-6.1-sol"]);
    expect(groups.flatMap((group) => group.rows).map((row) => row.option.id)).toEqual(["gpt-6.1-sol"]);
  });

  it("applies the team allowlist and the user's own toggles together", () => {
    const codexOff = togglesWithProvider(DEFAULT_AGENT_MODEL_TOGGLES, "codex", false);
    const groups = agentModelPickerGroups(codexOff, "claude-opus-5-5", ["gpt-6.1-sol", "claude-opus-5-5"]);
    // Allowed by the team but hidden by the user's own toggle: gone. The other
    // survives both.
    expect(groups.flatMap((group) => group.rows).map((row) => row.option.id)).toEqual(["claude-opus-5-5"]);
  });

  it("never renders an empty picker when the user's toggles and the team's allowlist are disjoint", () => {
    // Reachable without any repair firing: other models stay enabled, so
    // `normalizeAgentModelToggles` sees nothing wrong, yet every model the team
    // allows is one this user switched off.
    let toggles = togglesWithModel(DEFAULT_AGENT_MODEL_TOGGLES, "gpt-6.1-sol", false);
    toggles = togglesWithModel(toggles, "claude-opus-5-5", false);
    expect(hasEnabledAgentModel(toggles)).toBe(true);

    const groups = agentModelPickerGroups(toggles, "gpt-6-astra", ["gpt-6.1-sol", "claude-opus-5-5"]);
    // Team policy wins over the personal preference rather than stranding them.
    expect(groups.flatMap((group) => group.rows).map((row) => row.option.id)).toEqual([
      "gpt-6.1-sol",
      "claude-opus-5-5",
    ]);
  });

  it("keeps a shared successor visible while any of its retired rows was still on", () => {
    // GPT-5.5 and GPT-5.6 Sol both retire into GPT-6.1 Sol.
    const oneOff = normalizeAgentModelToggles({ providers: {}, models: { "gpt-5.5": false } });
    expect(isAgentModelEnabled(oneOff, "gpt-6.1-sol")).toBe(true);
    const bothOff = normalizeAgentModelToggles({ providers: {}, models: { "gpt-5.5": false, "gpt-5.6-sol": false } });
    expect(isAgentModelEnabled(bothOff, "gpt-6.1-sol")).toBe(false);
    // GPT-5.6 Luna and the retired Codex Spark 5.3 both retire into GPT-6 Luna.
    const lunaOff = normalizeAgentModelToggles({ providers: {}, models: { "gpt-5.6-luna": false } });
    expect(isAgentModelEnabled(lunaOff, "gpt-6-luna")).toBe(true);
    const lunaAndSparkOff = normalizeAgentModelToggles({
      providers: {},
      models: { "gpt-5.6-luna": false, "gpt-5.3-codex": false },
    });
    expect(isAgentModelEnabled(lunaAndSparkOff, "gpt-6-luna")).toBe(false);
    // A single retired row carries its flag straight to its successor.
    const terraOff = normalizeAgentModelToggles({ providers: {}, models: { "gpt-5.6-terra": false } });
    expect(isAgentModelEnabled(terraOff, "gpt-6.1-terra")).toBe(false);
  });

  it("keeps Fable 5.2 off for a person who switched off the Fable they last saw", () => {
    // Fable 5 and Fable 5.1 were never offered together, so a save that hid
    // Fable 5.1 carries no Fable 5 entry at all.
    const fable51Off = normalizeAgentModelToggles({ providers: {}, models: { "claude-fable-5-1": false } });
    expect(isAgentModelEnabled(fable51Off, "claude-fable-5-2")).toBe(false);
    // A save from before Fable 5.1 shipped still speaks for Fable.
    const fable5Off = normalizeAgentModelToggles({ providers: {}, models: { "claude-fable-5": false } });
    expect(isAgentModelEnabled(fable5Off, "claude-fable-5-2")).toBe(false);
    // Nothing switched off: Fable 5.2 shows.
    const nothingOff = normalizeAgentModelToggles({ providers: {}, models: {} });
    expect(isAgentModelEnabled(nothingOff, "claude-fable-5-2")).toBe(true);
  });

  it("drops stale model ids and garbage shapes while keeping explicit flags", () => {
    const toggles = normalizeAgentModelToggles({
      providers: { claude: true, codex: "nope" },
      models: {
        "claude-fable-5": false,
        "claude-fable-5-1": false,
        "claude-opus-5": false,
        "removed-model": false,
        "gpt-6.1-sol": "maybe",
      },
    });
    expect(isAgentModelEnabled(toggles, "claude-fable-5-2")).toBe(false);
    expect(isAgentModelEnabled(toggles, "claude-opus-5-5")).toBe(false);
    expect(isAgentModelEnabled(toggles, "gpt-6.1-sol")).toBe(true);
    expect(Object.keys(toggles.models)).not.toContain("removed-model");
    expect(Object.keys(toggles.models)).not.toContain("claude-fable-5-1");

    for (const garbage of [null, undefined, "junk", 42, []]) {
      const normalized = normalizeAgentModelToggles(garbage);
      expect(enabledAgentModelOptions(normalized)).toHaveLength(AGENT_MODEL_OPTIONS.length);
    }
  });
});
