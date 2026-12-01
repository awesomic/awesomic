import { describe, expect, it } from "bun:test";
import {
  AGENT_MODEL_OPTIONS,
  effectiveAgentReasoningEffort,
  getAgentModelOption,
  getAgentProviderForModel,
  getDefaultAgentModelForProvider,
  getModel,
  normalizeAgentModelId,
  reasoningLevelsFor,
  resolveTaskScopedAgentModel,
  visiblePriceNote,
} from "../agent-models";

describe("agent model catalog", () => {

  it("shows only the approved compact model set with Codex first", () => {
    expect(AGENT_MODEL_OPTIONS.map((option) => option.id)).toEqual([
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-6.1-terra",
      "gpt-6-luna",
      "claude-fable-5-2",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
    ]);
    expect(AGENT_MODEL_OPTIONS.find((option) => option.id === "gpt-6.1-terra")?.label).toBe("GPT-6.1 Terra");
    expect(AGENT_MODEL_OPTIONS.find((option) => option.id === "claude-fable-5-2")).toMatchObject({
      label: "Fable 5.2",
      expensive: true,
      priceNote: "$8/$40 per MTok — about 2× Opus",
    });
    // Retired picks stay replay-only: they no longer appear in the picker.
    const optionIds: readonly string[] = AGENT_MODEL_OPTIONS.map((option) => option.id);
    for (const retired of ["gpt-5.3-codex", "gpt-5.6-terra", "claude-fable-5-1", "claude-fable-5"]) {
      expect(optionIds).not.toContain(retired);
    }
  });

  it("registers Kimi K3 as a max-reasoning OpenCode model with its full context window", () => {
    expect(getModel("moonshotai/kimi-k3")).toMatchObject({
      name: "Kimi K3",
      provider: "opencode",
      supportsReasoning: true,
      maxContextTokens: 1_048_576,
      fixedReasoningEffort: "xhigh",
    });
  });

  it("keeps shipped model context metadata aligned with provider limits", () => {
    expect(getModel("gpt-6.1-sol")?.maxContextTokens).toBe(1_050_000);
    expect(getModel("gpt-6.1-terra")?.maxContextTokens).toBe(1_050_000);
    expect(getModel("claude-fable-5-2")?.maxContextTokens).toBe(1_000_000);
    expect(getModel("claude-haiku-5-5")?.maxContextTokens).toBe(1_000_000);
    expect(getModel("cursor/gemini-3.8-flash-high")?.maxContextTokens).toBe(1_048_576);
    expect(getModel("cursor/cursor-grok-4.6-high")?.maxContextTokens).toBe(500_000);
    expect(getModel("cursor/grok-4.7-high")?.maxContextTokens).toBe(256_000);
  });

  it("derives fixed reasoning for Kimi without changing other model preferences", () => {
    expect(effectiveAgentReasoningEffort("moonshotai/kimi-k3", "low")).toBe("xhigh");
    expect(effectiveAgentReasoningEffort("moonshotai/kimi-k3", "high")).toBe("xhigh");
    expect(effectiveAgentReasoningEffort("z-ai/glm-5.3", "low")).toBe("low");
    expect(effectiveAgentReasoningEffort("gpt-6.1-sol", "high")).toBe("high");
  });

  it("offers GLM 5.3 only the tiers it runs — no Medium, and Extra High is its top tier (#2988)", () => {
    expect(reasoningLevelsFor("z-ai/glm-5.3").map((level) => level.label)).toEqual(["Low", "High", "Extra High"]);
    expect(reasoningLevelsFor("claude-opus-5-5").map((level) => level.effort)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(reasoningLevelsFor("moonshotai/kimi-k3").map((level) => level.effort)).toEqual(["xhigh"]);
    expect(reasoningLevelsFor("cursor/gemini-3.1-pro")).toEqual([]);
  });

  it("sends a saved tier as saved, never moved to one the person did not pick (#2988)", () => {
    // Medium on GLM 5.3, which has no Medium, goes out as Medium: the worker
    // refuses it naming the tiers GLM 5.3 runs, and the person picks again.
    expect(effectiveAgentReasoningEffort("z-ai/glm-5.3", "medium")).toBe("medium");
    expect(effectiveAgentReasoningEffort("z-ai/glm-5.3", "xhigh")).toBe("xhigh");
    expect(effectiveAgentReasoningEffort("claude-sonnet-5-5", "medium")).toBe("medium");
    // A fixed-tier model sends its own tier whatever is saved.
    expect(effectiveAgentReasoningEffort("cursor/cursor-grok-4.6-high", "xhigh")).toBe("high");
  });

  it("registers GPT-6.1 Sol, GPT-6.1 Terra and the GPT-6 tiers as reasoning-capable Codex models with 1.05M context", () => {
    for (const [id, label] of [
      ["gpt-6-astra", "GPT-6 Astra"],
      ["gpt-6.1-sol", "GPT-6.1 Sol"],
      ["gpt-6.1-terra", "GPT-6.1 Terra"],
      ["gpt-6-luna", "GPT-6 Luna"],
    ] as const) {
      expect(AGENT_MODEL_OPTIONS.find((option) => option.id === id)).toMatchObject({
        id,
        label,
        provider: "codex",
      });
      expect(getModel(id)).toMatchObject({
        id,
        name: label,
        provider: "codex",
        supportsReasoning: true,
        maxContextTokens: 1_050_000,
      });
    }
  });

  it("resolves an unknown model id to the default model, never to the premium Astra row", () => {
    expect(getAgentModelOption("some-unknown-model").id).toBe("gpt-6.1-terra");
    expect(normalizeAgentModelId("gpt-6-astra")).toBe("gpt-6-astra");
  });

  it("normalizes stale removed model ids to current replacements", () => {
    expect(normalizeAgentModelId("gpt-5.3-codex")).toBe("gpt-6-luna");
    expect(normalizeAgentModelId("gpt-5.3-codex-spark")).toBe("gpt-6-luna");
    expect(normalizeAgentModelId("codex-spark")).toBe("gpt-6-luna");
    expect(normalizeAgentModelId("gpt-5.6-terra")).toBe("gpt-6.1-terra");
    expect(normalizeAgentModelId("claude-fable-5")).toBe("claude-fable-5-2");
    expect(normalizeAgentModelId("claude-fable-5-1")).toBe("claude-fable-5-2");
    expect(normalizeAgentModelId("claude-opus-5")).toBe("claude-opus-5-5");
    expect(normalizeAgentModelId("claude-sonnet-5")).toBe("claude-sonnet-5-5");
    expect(normalizeAgentModelId("claude-haiku-4-5")).toBe("claude-haiku-5-5");
    expect(normalizeAgentModelId("gpt-5.5")).toBe("gpt-6.1-sol");
    expect(normalizeAgentModelId("gpt-5.6-sol")).toBe("gpt-6.1-sol");
    expect(normalizeAgentModelId("gpt-5.6-luna")).toBe("gpt-6-luna");
    expect(normalizeAgentModelId("claude-opus-4-7")).toBe("claude-opus-5-5");
    expect(normalizeAgentModelId("claude-opus-4-7[1m]")).toBe("claude-opus-5-5");
    expect(normalizeAgentModelId("claude-opus-4-8[1m]")).toBe("claude-opus-5-5");
    expect(normalizeAgentModelId("claude-sonnet-4-6")).toBe("claude-sonnet-5-5");
  });

  it("maps every current Cursor runtime model to its user-selected picker model", () => {
    const runtimeAliases = [
      ["cursor/claude-opus-4-8-high", "claude-opus-5-5"],
      ["cursor/claude-opus-5-high", "claude-opus-5-5"],
      ["cursor/claude-fable-5-high", "claude-fable-5-2"],
      ["cursor/claude-sonnet-5-high", "claude-sonnet-5-5"],
      ["cursor/gpt-5.5-high", "gpt-6.1-sol"],
      ["cursor/gpt-5.6-sol-high", "gpt-6.1-sol"],
      ["cursor/gpt-5.6-terra-high", "gpt-6.1-terra"],
      ["cursor/gpt-5.6-luna-high", "gpt-6-luna"],
      ["cursor/gpt-5.3-codex", "gpt-6-luna"],
    ] as const;

    for (const [runtimeModel, pickerModel] of runtimeAliases) {
      expect(normalizeAgentModelId(runtimeModel)).toBe(pickerModel);
      expect(getAgentModelOption(runtimeModel).id).toBe(pickerModel);
    }
  });

  it("keeps provider defaults explicit when catalog order changes", () => {
    expect(getDefaultAgentModelForProvider("codex")).toBe("gpt-6.1-terra");
    expect(getDefaultAgentModelForProvider("opencode")).toBe("z-ai/glm-5.3");
    expect(getDefaultAgentModelForProvider("claude")).toBe("claude-sonnet-5-5");
  });

  it("derives the provider from the selected supported model", () => {
    expect(getAgentProviderForModel("gpt-6-astra")).toBe("codex");
    expect(getAgentProviderForModel("gpt-6.1-sol")).toBe("codex");
    expect(getAgentProviderForModel("gpt-6.1-terra")).toBe("codex");
    expect(getAgentProviderForModel("gpt-6-luna")).toBe("codex");
    expect(getAgentProviderForModel("claude-fable-5-2")).toBe("claude");
    expect(getAgentProviderForModel("claude-opus-5-5")).toBe("claude");
    expect(getAgentProviderForModel("claude-sonnet-5-5")).toBe("claude");
    expect(getAgentProviderForModel("claude-haiku-5-5")).toBe("claude");
  });

  it("uses the active session provider default before the global favorite", () => {
    expect(
      resolveTaskScopedAgentModel({
        taskModel: undefined,
        sessionModel: null,
        favoriteModel: "gpt-6.1-sol",
        sessionProvider: "claude",
      }),
    ).toBe("claude-sonnet-5-5");
  });

  it("uses the active session model before a same-provider global favorite", () => {
    expect(
      resolveTaskScopedAgentModel({
        taskModel: undefined,
        sessionModel: "gpt-6-luna",
        favoriteModel: "gpt-6.1-sol",
        sessionProvider: "codex",
      }),
    ).toBe("gpt-6-luna");
  });

  it("preserves a task-specific model override over the active session provider", () => {
    expect(
      resolveTaskScopedAgentModel({
        taskModel: "gpt-6.1-sol",
        sessionModel: "gpt-6-luna",
        favoriteModel: "claude-sonnet-5-5",
        sessionProvider: "claude",
      }),
    ).toBe("gpt-6.1-sol");
  });
});

describe("visiblePriceNote", () => {
  const priced = AGENT_MODEL_OPTIONS.find((option) => option.priceNote);

  it("shows the per-MTok note on the web", () => {
    if (!priced) throw new Error("catalog has no priced model");
    expect(visiblePriceNote(priced)).toBe(priced.priceNote);
  });

  it("hides every price note inside the iOS app", () => {
    const previousWindow = globalThis.window;
    Object.assign(globalThis, {
      window: { __AWESOMIC_SHELL__: { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] } },
    });
    try {
      for (const option of AGENT_MODEL_OPTIONS) expect(visiblePriceNote(option)).toBeUndefined();
    } finally {
      Object.assign(globalThis, { window: previousWindow });
    }
  });
});
