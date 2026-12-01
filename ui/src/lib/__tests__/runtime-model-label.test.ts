import { describe, expect, it } from "bun:test";
import { AGENT_MODEL_OPTIONS, DEFAULT_AGENT_MODEL_ID, MODELS, normalizeAgentModelId } from "../agent-models";
import CATALOG from "../generated/model-catalog.json";
import {
  assistantAvatarModel,
  RUNTIME_MODEL_CATALOG_REVISION,
  runtimeModelDisplay,
  runtimeModelLabel,
} from "../runtime-model-label";

describe("runtime model labels never substitute another model", () => {
  it("names the Cursor model that actually ran", () => {
    // The live defect: a cursor/composer-2.5 turn rendered as "GPT-5.6 Terra".
    expect(runtimeModelLabel("cursor/composer-2.5")).toBe("Composer 2.5");
    expect(runtimeModelDisplay("cursor/composer-2.5")).toMatchObject({ provider: "cursor", known: true });
  });

  it("does NOT return the picker default for a model the picker does not offer", () => {
    // This is the regression guard. `normalizeAgentModelId` answers a different
    // question and legitimately falls back; display must not.
    expect(normalizeAgentModelId("cursor/composer-2.5")).toBe(DEFAULT_AGENT_MODEL_ID);
    expect(runtimeModelLabel("cursor/composer-2.5")).not.toBe(
      AGENT_MODEL_OPTIONS.find((option) => option.id === DEFAULT_AGENT_MODEL_ID)?.label,
    );
  });

  it("keeps a routed Cursor token under its own Cursor name, not the native one", () => {
    // `cursor/claude-fable-5-high` is a Cursor-owned variant. Calling it
    // "Fable 5" is exactly the equivalence claim the contract refuses to make.
    expect(runtimeModelLabel("cursor/claude-fable-5-high")).toBe("Cursor Fable 5 High");
    expect(runtimeModelLabel("cursor/claude-opus-4-8-high")).toBe("Cursor Opus 4.8 High");
    expect(runtimeModelLabel("cursor/claude-opus-4-8-high")).not.toContain("Opus 5");
  });

  it("names native models exactly", () => {
    expect(runtimeModelLabel("claude-fable-5")).toBe("Fable 5");
    expect(runtimeModelLabel("claude-fable-5-1")).toBe("Fable 5.1");
    expect(runtimeModelLabel("claude-fable-5-2")).toBe("Fable 5.2");
    expect(runtimeModelLabel("gpt-5.6-terra")).toBe("GPT-5.6 Terra");
    expect(runtimeModelLabel("gpt-6.1-terra")).toBe("GPT-6.1 Terra");
    expect(runtimeModelLabel("gpt-5.3-codex")).toBe("Codex Spark 5.3");
    expect(runtimeModelLabel("moonshotai/kimi-k3")).toBe("Kimi K3");
  });

  it("names a retired model as itself rather than the nearest current pick", () => {
    // The picker maps Opus 4.8 and Opus 5 to Opus 5.5 as a nearest selectable
    // entry. A transcript must not: that turn really did run the older model.
    expect(normalizeAgentModelId("claude-opus-4-8[1m]")).toBe("claude-opus-5-5");
    expect(runtimeModelLabel("claude-opus-4-8[1m]")).toBe("Opus 4.8 1M");
    expect(normalizeAgentModelId("claude-opus-5")).toBe("claude-opus-5-5");
    expect(runtimeModelLabel("claude-opus-5")).toBe("Opus 5");
  });

  it("shows an unknown id as itself instead of guessing", () => {
    expect(runtimeModelDisplay("vendor/model-that-does-not-exist")).toEqual({
      label: "vendor/model-that-does-not-exist",
      provider: null,
      known: false,
    });
  });

  it("handles absent and empty ids without inventing a model", () => {
    for (const value of [undefined, null, "", "   "]) {
      expect(runtimeModelDisplay(value)).toEqual({ label: "Unknown model", provider: null, known: false });
    }
  });

  it("carries the catalog revision the labels came from", () => {
    // The revision is a date stamp plus a digest of the catalog rows, so a row
    // edit moves it on its own and labels generated under older rows cannot
    // pass themselves off as current.
    expect(RUNTIME_MODEL_CATALOG_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}\+[0-9a-f]{12}$/);
  });
});

describe("the assistant avatar never claims a provider it does not know", () => {
  it("names the provider mark for a model the catalog knows", () => {
    expect(assistantAvatarModel("cursor/composer-2.5")).toEqual({ label: "Composer 2.5", provider: "cursor" });
    expect(assistantAvatarModel("gpt-5.5")).toMatchObject({ provider: "codex" });
  });

  it("keeps naming a retired Claude model that old transcripts still carry", () => {
    // These two left the generated catalog when the worker stopped offering
    // them. A turn that really did run Opus 4.7 must keep saying "Opus 4.7"
    // instead of degrading to the family name.
    for (const [id, label] of [
      ["claude-opus-4-7", "Opus 4.7"],
      ["claude-opus-4-8", "Opus 4.8"],
    ] as const) {
      expect({ id, inCatalog: runtimeModelDisplay(id).known }).toEqual({ id, inCatalog: false });
      expect({ id, ...assistantAvatarModel(id) }).toEqual({ id, label, provider: "claude" });
    }
  });

  it("keeps the family fallbacks for an id that ships before the catalog regenerates", () => {
    expect(assistantAvatarModel("claude-not-yet-in-catalog")).toEqual({ label: "Claude", provider: "claude" });
    expect(assistantAvatarModel("gpt-not-yet-in-catalog")).toEqual({ label: "Codex", provider: "codex" });
    expect(assistantAvatarModel("o9-preview")).toEqual({ label: "Codex", provider: "codex" });
    expect(assistantAvatarModel("cursor/not-yet-in-catalog")).toEqual({
      label: "cursor/not-yet-in-catalog",
      provider: "cursor",
    });
  });

  it("returns no provider for an id outside every known family", () => {
    // The defect this guards: the catch-all used to ask `modelToProvider`,
    // whose own fallback is `MODELS[0]` — so an id with nothing to do with
    // Codex silently rendered the Codex mark. The label was already honest
    // (the raw id); the provider was a confident wrong answer of exactly the
    // kind this module exists to remove.
    for (const id of ["grok-5", "gemini-3.6-flash", "mistral-large", "xai/grok-5"]) {
      expect({ id, inCatalog: runtimeModelDisplay(id).known }).toEqual({ id, inCatalog: false });
      expect({ id, ...assistantAvatarModel(id) }).toEqual({ id, label: id, provider: null });
    }
  });

  it("returns no provider for an absent or empty id", () => {
    for (const value of [undefined, ""]) {
      expect(assistantAvatarModel(value)).toEqual({ label: "Unknown model", provider: null });
    }
  });
});

describe("the picker agrees with the worker's generated catalog", () => {
  it("every picker model exists in the catalog with the same provider, fixed tier, and context window", () => {
    // The picker list is hand-maintained; the catalog is generated from the
    // worker's canonical rows and drift-checked in CI. Pinning them together
    // is what stops the two from quietly disagreeing about a model's tier or
    // context window, which is the class of defect this whole issue is about.
    for (const model of MODELS) {
      const row = CATALOG.models.find((candidate) => candidate.id === model.id);
      expect({ id: model.id, known: Boolean(row) }).toEqual({ id: model.id, known: true });
      if (!row) continue;
      expect({ id: model.id, provider: row.provider }).toEqual({ id: model.id, provider: model.provider });
      // `fixedEffort` is Studio pinning the tier; `encodedEffort` is the tier
      // the Cursor token id encodes. Both mean exactly one tier runs, and the
      // picker expresses both the same way — as `fixedReasoningEffort`.
      expect({ id: model.id, fixed: row.fixedEffort ?? row.encodedEffort }).toEqual({
        id: model.id,
        fixed: model.fixedReasoningEffort ?? null,
      });
      expect({ id: model.id, context: row.contextTokens }).toEqual({
        id: model.id,
        context: model.maxContextTokens,
      });
    }
  });

  // The assertions above pin the facts the two lists SHARE. This one pins the
  // direction that actually reaches a user: the picker must never offer a
  // reasoning choice the worker's admission boundary refuses. It did — the
  // picker offered all four levels for `cursor/gemini-3.1-pro`, where
  // `assertRequestedEffortSupported` refuses every one, and for
  // `cursor/cursor-grok-4.6-high` and `cursor/glm-5.2-max`, where only the tier
  // encoded in the token id runs. Provider/fixed/context parity alone could not
  // see it, because the catalog expressed "no tier" and "tier encoded in the
  // id" identically as an empty `efforts` list.
  it("never offers a reasoning choice the contract refuses", () => {
    for (const model of MODELS) {
      const row = CATALOG.models.find((candidate) => candidate.id === model.id);
      if (!row) continue;
      // A free choice requires the contract to accept a free choice.
      if (model.supportsReasoning && !model.fixedReasoningEffort) {
        expect({ id: model.id, offersFreeChoice: row.efforts.length > 0 }).toEqual({
          id: model.id,
          offersFreeChoice: true,
        });
      }
      // And a model that runs exactly one tier must say so rather than hiding
      // the control or opening it up.
      const oneTier = row.fixedEffort ?? row.encodedEffort;
      expect({ id: model.id, pinned: model.fixedReasoningEffort ?? null }).toEqual({
        id: model.id,
        pinned: oneTier,
      });
    }
  });

  it("only offers models the catalog marks selectable, never a legacy replay row", () => {
    for (const option of AGENT_MODEL_OPTIONS) {
      const row = CATALOG.models.find((candidate) => candidate.id === option.id);
      expect({ id: option.id, selectable: row?.selectable }).toEqual({ id: option.id, selectable: true });
    }
  });

  it("pins Kimi K3 as the one fixed-policy model the picker must render as fixed", () => {
    const kimi = CATALOG.models.find((model) => model.id === "moonshotai/kimi-k3");
    expect(kimi?.fixedEffort).toBe("xhigh");
    expect(kimi?.efforts).toEqual([]);
  });
});
