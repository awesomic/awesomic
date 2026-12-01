import { describe, expect, it } from "bun:test";

import { AGENT_MODEL_OPTIONS } from "../agent-models";
import { IMAGE_MODELS } from "../image-models";
import { ARCHETYPE_META, COST_META, type ModelArchetype, type ModelCostTier, type ModelHint } from "../model-hints";
import { VIDEO_MODELS } from "../video-models";

const ARCHETYPES: ModelArchetype[] = ["top-tier", "balanced", "fast-cheap", "value"];
const COSTS: ModelCostTier[] = ["low", "mid", "high"];

describe("model-hints contract", () => {
  it("pins the archetype labels shown on the chips", () => {
    expect(ARCHETYPE_META["top-tier"].label).toBe("Top-tier");
    expect(ARCHETYPE_META.balanced.label).toBe("Balanced");
    expect(ARCHETYPE_META["fast-cheap"].label).toBe("Fast & cheap");
    expect(ARCHETYPE_META.value.label).toBe("Value");
  });

  it("pins the cost tiers to dollar signs", () => {
    expect(COST_META.low.signs).toBe("$");
    expect(COST_META.mid.signs).toBe("$$");
    expect(COST_META.high.signs).toBe("$$$");
  });
});

function assertHint(hint: ModelHint): void {
  expect(ARCHETYPES).toContain(hint.archetype);
  expect(COSTS).toContain(hint.cost);
  expect(hint.bestFor.length).toBeGreaterThan(0);
  expect(hint.bestFor.split(" ").length).toBeLessThanOrEqual(6);
}

describe("registry hints", () => {
  it("gives every agent model a valid hint", () => {
    for (const option of AGENT_MODEL_OPTIONS) assertHint(option.hint);
  });

  it("gives every image model a valid hint", () => {
    for (const model of IMAGE_MODELS) assertHint(model.hint);
  });

  it("gives every video model a valid hint", () => {
    for (const model of VIDEO_MODELS) assertHint(model.hint);
  });
});
