import { describe, expect, test } from "bun:test";
import { ValidationError } from "@/shared/index.ts";
import { assertRequestedEffortSupported } from "../admission.ts";

const accept = (
  model: string | undefined,
  provider: Parameters<typeof assertRequestedEffortSupported>[1],
  effort?: "low" | "medium" | "high" | "xhigh",
) => assertRequestedEffortSupported(model, provider, effort);

describe("effort admission is binding, not advisory", () => {
  test("a fixed-policy model rejects any other tier and names the one it runs", () => {
    // Kimi K3 is pinned to xhigh. Accepting "high" here is what produced the
    // silent max→high downgrade: the request said high, the run said max.
    expect(() => accept("moonshotai/kimi-k3", "opencode", "high")).toThrow(ValidationError);
    try {
      accept("moonshotai/kimi-k3", "opencode", "high");
      throw new Error("expected a refusal");
    } catch (error) {
      const refusal = error as ValidationError & { fields?: Record<string, string> };
      expect(refusal.message).toBe("reasoning_effort is fixed for this model");
      // The message has to name the tier that actually runs, or the caller
      // cannot tell what to send instead.
      expect(refusal.fields?.reasoning_effort).toContain("xhigh");
    }
  });

  test("a fixed-policy model accepts its own tier and an omitted tier", () => {
    expect(() => accept("moonshotai/kimi-k3", "opencode", "xhigh")).not.toThrow();
    expect(() => accept("moonshotai/kimi-k3", "opencode", undefined)).not.toThrow();
  });

  test("a model with no Studio-comparable tier rejects a supplied effort", () => {
    // gpt-5.3-codex exposes no Studio tier, but the Codex adapter still forwards
    // a supplied value into SDK and CLI config. Accepting it would silently run a
    // tier the catalog says the model does not support.
    for (const effort of ["low", "medium", "high", "xhigh"] as const) {
      expect(() => accept("gpt-5.3-codex", "codex", effort)).toThrow(
        "reasoning_effort is not supported for this model",
      );
    }
    let refusal: (ValidationError & { fields?: Record<string, string> }) | undefined;
    try {
      accept("gpt-5.3-codex", "codex", "high");
    } catch (error) {
      refusal = error as ValidationError & { fields?: Record<string, string> };
    }
    expect(refusal?.fields?.reasoning_effort).toContain("omit reasoning_effort");
    expect(refusal?.fields?.reasoning_effort).not.toBe("Codex Spark 5.3 supports ");
    expect(() => accept("gpt-5.3-codex", "codex", undefined)).not.toThrow();
  });

  test("a model that exposes tiers accepts all of them", () => {
    for (const effort of ["low", "medium", "high", "xhigh"] as const) {
      expect(() => accept("claude-fable-5", "claude", effort)).not.toThrow();
      expect(() => accept("gpt-5.5", "codex", effort)).not.toThrow();
    }
  });

  test("an unknown model is left to the model validator, not double-reported", () => {
    // assertSupportedModel owns "is this a real model"; two errors for one
    // mistake would just be confusing.
    expect(() => accept("claude-opus-9", "claude", "high")).not.toThrow();
    expect(() => accept(undefined, "claude", "high")).not.toThrow();
  });

  test("a model requested under the wrong provider is left to the model validator", () => {
    expect(() => accept("claude-fable-5", "codex", "high")).not.toThrow();
  });

  test("a Cursor token accepts the tier it actually encodes and refuses the rest", () => {
    // `-high` really does run high, so accepting "high" states the truth. This
    // is the exact shape the real UI sends for a Cursor model; refusing it
    // broke every Cursor turn until a live turn caught it.
    expect(() => accept("cursor/claude-fable-5-high", "cursor", "high")).not.toThrow();
    expect(() => accept("cursor/gemini-3.8-flash-high", "cursor", "high")).not.toThrow();
    expect(() => accept("cursor/glm-5.2-max", "cursor", "xhigh")).not.toThrow();
    // A tier the token does not run is still a request for something else.
    expect(() => accept("cursor/claude-fable-5-high", "cursor", "low")).toThrow(ValidationError);
    expect(() => accept("cursor/glm-5.2-max", "cursor", "medium")).toThrow(ValidationError);
    // Composer's reasoning is Cursor's to choose, so the value is inert.
    expect(() => accept("cursor/composer-2.5", "cursor", "low")).not.toThrow();
  });

  test("a token-encoded tier conflict names the tier the token runs", () => {
    // `cursorTokenEffort` gives every Cursor row `selectable: []`, so an
    // encoded-tier conflict is the ONLY thing that reaches the empty-selectable
    // branch — and that branch said the model exposes no reasoning tier at all.
    // That is backwards: `cursor/claude-fable-5-high` does run a tier, and the
    // caller asked for a different one. Telling them to omit the field names
    // the wrong mistake and hides the tier they could have sent instead.
    for (const [model, encoded, requested] of [
      ["cursor/claude-fable-5-high", "high", "low"],
      ["cursor/glm-5.2-max", "xhigh", "medium"],
    ] as const) {
      let refusal: (ValidationError & { fields?: Record<string, string> }) | undefined;
      try {
        accept(model, "cursor", requested);
      } catch (error) {
        refusal = error as ValidationError & { fields?: Record<string, string> };
      }
      expect(refusal).toBeInstanceOf(ValidationError);
      expect(refusal?.message).toBe("reasoning_effort conflicts with the tier this model encodes");
      const detail = refusal?.fields?.reasoning_effort ?? "";
      // The tier that actually runs has to be in the message, or the caller
      // cannot tell what to send instead.
      expect(detail).toContain(encoded);
      expect(detail).not.toContain("does not expose a reasoning tier");
    }
  });
});
