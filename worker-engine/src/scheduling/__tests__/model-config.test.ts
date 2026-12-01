import { describe, expect, test } from "bun:test";
import { assertRequestedEffortSupported } from "@/agent/model-capabilities/admission.ts";
import { CAPABILITY_ROWS, capabilityRow } from "@/agent/model-capabilities/catalog.ts";
import { AGENT_MODELS_BY_PROVIDER } from "@/agent/turn-start.ts";
import { ValidationError } from "@/shared/index.ts";
import {
  DEFAULT_SCHEDULE_MODEL,
  DEFAULT_SCHEDULE_REASONING_EFFORT,
  normalizeScheduleModelConfig,
  parseScheduleProvider,
  providerForScheduleModel,
  SCHEDULE_PROVIDERS,
} from "../model-config.ts";

describe("schedule provider vocabulary", () => {
  /**
   * A provider list written out by hand is a copy, and this copy drifted: the
   * schedule API route refused `cursor` long after the scheduling boundary
   * started accepting it. Projecting the vocabulary from the capability catalog
   * means a provider exists for schedules exactly when the catalog has rows for
   * it, and no second edit can disagree.
   */
  test("is the set of providers the capability catalog declares", () => {
    expect([...SCHEDULE_PROVIDERS].sort().join(",")).toEqual(Object.keys(AGENT_MODELS_BY_PROVIDER).sort().join(","));
  });

  test("every declared provider has at least one model", () => {
    for (const provider of SCHEDULE_PROVIDERS) {
      expect(AGENT_MODELS_BY_PROVIDER[provider].length).toBeGreaterThan(0);
    }
  });

  test("parses each declared provider and refuses anything else", () => {
    for (const provider of SCHEDULE_PROVIDERS) {
      expect(parseScheduleProvider(provider)).toBe(provider);
    }
    expect(parseScheduleProvider(undefined)).toBeUndefined();
    expect(parseScheduleProvider(null)).toBeUndefined();
    for (const bad of ["anthropic", "openai", "", 7, {}]) {
      expect(() => parseScheduleProvider(bad)).toThrow(ValidationError);
    }
  });

  test("the parser and the normalizer agree on what a provider is", () => {
    for (const bad of ["anthropic", "openai", 7]) {
      expect(() => parseScheduleProvider(bad)).toThrow(ValidationError);
      expect(() => normalizeScheduleModelConfig({ provider: bad })).toThrow(ValidationError);
    }
  });
});

describe("schedule model config", () => {
  test("defaults to an explicit model and reasoning effort", () => {
    expect(normalizeScheduleModelConfig({})).toEqual({
      provider: "claude",
      model: DEFAULT_SCHEDULE_MODEL,
      reasoningEffort: DEFAULT_SCHEDULE_REASONING_EFFORT,
    });
  });

  test("derives provider from a supplied model", () => {
    expect(providerForScheduleModel("claude-opus-4-8[1m]")).toBe("claude");
    expect(providerForScheduleModel("gpt-6.1-sol")).toBe("codex");
    expect(providerForScheduleModel("z-ai/glm-5.3")).toBe("opencode");
    expect(providerForScheduleModel("moonshotai/kimi-k3")).toBe("opencode");
    expect(normalizeScheduleModelConfig({ model: "gpt-6.1-sol", reasoningEffort: "xhigh" })).toEqual({
      provider: "codex",
      model: "gpt-6.1-sol",
      reasoningEffort: "xhigh",
    });
    expect(normalizeScheduleModelConfig({ model: "z-ai/glm-5.3", reasoningEffort: "xhigh" })).toEqual({
      provider: "opencode",
      model: "z-ai/glm-5.3",
      reasoningEffort: "xhigh",
    });
    // Kimi K3 is pinned to one tier, so asking for another is refused rather
    // than quietly upgraded — see the fixed-policy tests below.
    expect(normalizeScheduleModelConfig({ model: "moonshotai/kimi-k3", reasoningEffort: "xhigh" })).toEqual({
      provider: "opencode",
      model: "moonshotai/kimi-k3",
      reasoningEffort: "xhigh",
    });
  });

  test("a fixed-policy model takes its pinned tier only when the caller names none", () => {
    // The pinned tier is read from the capability catalog rather than from a
    // hardcoded model id here, so schedules cannot drift from the rest of Studio.
    const pinned = capabilityRow("moonshotai/kimi-k3")?.effort.fixed;
    if (!pinned) throw new Error("expected the catalog to declare a fixed policy for Kimi K3");
    expect(pinned).toBe("xhigh");
    // No request to preserve: the catalog's declared tier is the honest answer.
    for (const omitted of [undefined, null, ""]) {
      expect(normalizeScheduleModelConfig({ model: "moonshotai/kimi-k3", reasoningEffort: omitted })).toEqual({
        provider: "opencode",
        model: "moonshotai/kimi-k3",
        reasoningEffort: pinned,
      });
    }
    // Asking for the pinned tier by name is the same request, so it stands.
    expect(normalizeScheduleModelConfig({ model: "moonshotai/kimi-k3", reasoningEffort: pinned })).toEqual({
      provider: "opencode",
      model: "moonshotai/kimi-k3",
      reasoningEffort: pinned,
    });
  });

  test("a fixed-policy model refuses a tier it cannot honour instead of rewriting it", () => {
    // This used to return `{ reasoningEffort: "xhigh" }` with a 201: the tier
    // the user chose and the tier that ran were different, and nothing said so.
    // The chat door has always refused the same pair.
    for (const requested of ["low", "medium", "high"]) {
      expect(() => normalizeScheduleModelConfig({ model: "moonshotai/kimi-k3", reasoningEffort: requested })).toThrow(
        "reasoning_effort is fixed for this model",
      );
    }
  });

  test("a model with no fixed policy still honours the requested tier", () => {
    expect(capabilityRow("z-ai/glm-5.3")?.effort.fixed).toBeNull();
    expect(normalizeScheduleModelConfig({ model: "z-ai/glm-5.3", reasoningEffort: "low" })).toEqual({
      provider: "opencode",
      model: "z-ai/glm-5.3",
      reasoningEffort: "low",
    });
  });

  test("accepts Fable 5.2 for a newly authored schedule", () => {
    expect(providerForScheduleModel("claude-fable-5-2")).toBe("claude");
    expect(normalizeScheduleModelConfig({ model: "claude-fable-5-2" })).toEqual({
      provider: "claude",
      model: "claude-fable-5-2",
      reasoningEffort: DEFAULT_SCHEDULE_REASONING_EFFORT,
    });
  });

  test("a newly authored schedule on a retired model is saved on its successor", () => {
    expect(normalizeScheduleModelConfig({ model: "claude-fable-5" })).toMatchObject({ model: "claude-fable-5-2" });
    expect(normalizeScheduleModelConfig({ model: "claude-fable-5-1" })).toMatchObject({ model: "claude-fable-5-2" });
    expect(normalizeScheduleModelConfig({ model: "gpt-5.6-terra" })).toMatchObject({
      provider: "codex",
      model: "gpt-6.1-terra",
    });
    expect(normalizeScheduleModelConfig({ model: "gpt-5.5" })).toMatchObject({
      provider: "codex",
      model: "gpt-6.1-sol",
    });
    expect(normalizeScheduleModelConfig({ model: "z-ai/glm-5.2" })).toMatchObject({ model: "z-ai/glm-5.3" });
    // Never backwards: a successor stays itself.
    expect(normalizeScheduleModelConfig({ model: "gpt-6.1-sol" })).toMatchObject({ model: "gpt-6.1-sol" });
  });

  test("a replay-only model without a successor is still refused for a newly authored schedule", () => {
    expect(() => normalizeScheduleModelConfig({ model: "claude-sonnet-4-6" })).toThrow(
      "model is not selectable for new turns",
    );
  });

  test("lets existing schedules replay retired executable models and run retired picks as their successor", () => {
    expect(normalizeScheduleModelConfig({ model: "claude-opus-4-8[1m]", allowReplayOnlyModel: true })).toMatchObject({
      provider: "claude",
      model: "claude-opus-4-8[1m]",
    });
    expect(normalizeScheduleModelConfig({ model: "claude-fable-5", allowReplayOnlyModel: true })).toMatchObject({
      provider: "claude",
      model: "claude-fable-5-2",
    });
    for (const [retired, successor] of [
      ["gpt-5.5", "gpt-6.1-sol"],
      ["gpt-5.6-sol", "gpt-6.1-sol"],
      ["gpt-5.6-terra", "gpt-6.1-terra"],
      ["gpt-5.6-luna", "gpt-6-luna"],
      ["gpt-5.3-codex", "gpt-6-luna"],
      ["claude-fable-5-1", "claude-fable-5-2"],
      ["claude-sonnet-5", "claude-sonnet-5-5"],
      ["claude-haiku-4-5", "claude-haiku-5-5"],
      ["z-ai/glm-5.2", "z-ai/glm-5.3"],
    ] as const) {
      expect(normalizeScheduleModelConfig({ model: retired, allowReplayOnlyModel: true }).model).toBe(successor);
    }
  });

  test("rejects provider/model mismatches and invalid effort", () => {
    expect(() => normalizeScheduleModelConfig({ provider: "claude", model: "gpt-6.1-sol" })).toThrow();
    expect(() => normalizeScheduleModelConfig({ reasoningEffort: "max" })).toThrow();
  });
});

/**
 * A schedule used to validate its reasoning effort only as a VALUE — "is it one
 * of low/medium/high/xhigh?" — exactly the defect the capability contract
 * exists to stop, still live on this path after the chat route was fixed. The
 * effort was never checked against the model it was stored with, so the same
 * pair got two different answers depending on which door it came through.
 */
describe("scheduled model + effort admission matches the chat path", () => {
  test("a token that encodes its own tier is stored at that tier, not the generic default", () => {
    // `cursor/glm-5.2-max` runs Cursor's top tier and has no separate effort
    // flag. `DEFAULT_SCHEDULE_REASONING_EFFORT` is a blanket "high", so an
    // omitted effort stored a tier the token provably does not run.
    expect(capabilityRow("cursor/glm-5.2-max")?.effort.whenOmitted).toBe("xhigh");
    expect(normalizeScheduleModelConfig({ model: "cursor/glm-5.2-max" })).toEqual({
      provider: "cursor",
      model: "cursor/glm-5.2-max",
      reasoningEffort: "xhigh",
    });
  });

  test("a stored schedule at a tier its model no longer runs is refused, not moved to another tier (#2988)", () => {
    // GLM 5.3 offered Medium until it was found to run as a neighbouring tier.
    // The fire refuses it, so the schedule pauses and its owner picks again;
    // nothing raises it to High on their behalf.
    expect(() =>
      normalizeScheduleModelConfig({ model: "z-ai/glm-5.3", reasoningEffort: "medium", allowReplayOnlyModel: true }),
    ).toThrow("reasoning_effort is not supported for this model");
    // A retired GLM 5.2 schedule runs as GLM 5.3 and keeps a tier 5.3 offers.
    expect(
      normalizeScheduleModelConfig({ model: "z-ai/glm-5.2", reasoningEffort: "low", allowReplayOnlyModel: true }),
    ).toEqual({ provider: "opencode", model: "z-ai/glm-5.3", reasoningEffort: "low" });
  });

  test("a new schedule asking GLM 5.3 for Medium is refused, naming the tiers it runs", () => {
    expect(() => normalizeScheduleModelConfig({ model: "z-ai/glm-5.3", reasoningEffort: "medium" })).toThrow(
      ValidationError,
    );
    try {
      normalizeScheduleModelConfig({ model: "z-ai/glm-5.3", reasoningEffort: "medium" });
    } catch (error) {
      expect((error as ValidationError).fields).toEqual({ reasoning_effort: "GLM 5.3 supports low, high, xhigh" });
    }
  });

  test("an effort the selected model cannot run is refused before the schedule is stored", () => {
    // The chat route already refuses both of these pairs. Accepting them here
    // meant the tier the user chose and the tier that ran were different, with
    // nothing saying so.
    expect(() => normalizeScheduleModelConfig({ model: "cursor/claude-fable-5-high", reasoningEffort: "low" })).toThrow(
      ValidationError,
    );
    expect(() => normalizeScheduleModelConfig({ model: "cursor/glm-5.2-max", reasoningEffort: "high" })).toThrow(
      ValidationError,
    );
  });

  test("a no-tier model is refused before a schedule stores a fake effort", () => {
    const row = capabilityRow("cursor/gemini-3.1-pro");
    expect(row?.selectable).toBe(true);
    expect(row?.effort.fixed).toBeNull();
    expect(row?.effort.selectable).toEqual([]);
    expect(row?.effort.whenOmitted).toBeNull();
    expect(() => normalizeScheduleModelConfig({ model: "cursor/gemini-3.1-pro" })).toThrow(ValidationError);
  });

  test("a provider-managed model is refused before a schedule stores a fake Studio tier", () => {
    const row = capabilityRow("cursor/composer-2.5");
    expect(row?.effort.whenOmitted).toBe("provider_managed");
    expect(() => normalizeScheduleModelConfig({ provider: "cursor", model: "cursor/composer-2.5" })).toThrow(
      "model reasoning is provider-managed and cannot be scheduled yet",
    );
    expect(() =>
      normalizeScheduleModelConfig({ provider: "cursor", model: "cursor/composer-2.5", reasoningEffort: "high" }),
    ).toThrow("model reasoning is provider-managed and cannot be scheduled yet");
  });

  test("every schedulable selectable model resolves to an effort the chat boundary also accepts", () => {
    const rejected: string[] = [];
    for (const row of CAPABILITY_ROWS.filter((entry) => entry.selectable)) {
      if (
        row.effort.fixed === null &&
        row.effort.selectable.length === 0 &&
        (row.effort.whenOmitted === null || row.effort.whenOmitted === "provider_managed")
      ) {
        continue;
      }
      const config = normalizeScheduleModelConfig({ provider: row.provider, model: row.id });
      try {
        assertRequestedEffortSupported(config.model, config.provider, config.reasoningEffort);
      } catch {
        rejected.push(`${row.id}:${config.reasoningEffort}`);
      }
    }
    expect(rejected).toEqual([]);
  });
});
