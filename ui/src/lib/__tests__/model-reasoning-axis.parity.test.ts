/**
 * The model picker's `supportsReasoning` is a hand-maintained copy of a fact the
 * backend already owns: whether `worker-engine`'s capability catalog accepts any
 * Studio effort tier for that model. Two catalogs, no shared boundary — so they
 * drifted, in both directions, and nothing noticed:
 *
 *  - `gpt-5.3-codex` and `cursor/gemini-3.1-pro` accept NO tier, yet the picker
 *    offered a free chooser; every level a user picked was one the backend
 *    refused.
 *  - `claude-sonnet-5` and `claude-haiku-4-5` accept all four via
 *    `sdk_thinking_budget`, yet both were flagged `false`.
 *
 * The second pair stayed invisible because the field was declared on every model
 * and read by nothing. Making the selector read it turned that dead data into a
 * hidden control, which is how a documentation-only field becomes a regression.
 *
 * This test is the boundary those two catalogs never had. It lives in `src/lib`
 * deliberately: the UI lane in `.github/workflows/tests.yml` excludes the
 * `components` and `pages` areas wholesale, so a test next to the selector runs
 * in no lane at all and could not have caught this.
 */
import { describe, expect, test } from "bun:test";
import {
  acceptsRequestedEffort,
  capabilityRow,
  offeredEffortAtOrBelow,
} from "../../../../worker-engine/src/agent/model-capabilities/catalog.ts";
import {
  AGENT_REASONING_EFFORTS,
  effectiveAgentReasoningEffort,
  MODELS,
  offeredReasoningEffortAtOrBelow,
  reasoningControlFor,
  reasoningLevelsFor,
} from "../agent-models";

describe("model reasoning axis parity", () => {
  test("every picker model has a backing capability row", () => {
    const missing = MODELS.filter((model) => capabilityRow(model.id) === null).map((m) => m.id);
    expect(missing).toEqual([]);
  });

  test.each(
    MODELS.map((model) => [model.id, model] as const),
  )("%s advertises a reasoning control only when the backend accepts a tier", (_id, model) => {
    const row = capabilityRow(model.id);
    if (!row) throw new Error(`no capability row for ${model.id}`);

    const accepted = AGENT_REASONING_EFFORTS.filter((effort) => acceptsRequestedEffort(row, effort));

    expect(model.supportsReasoning).toBe(accepted.length > 0);
  });

  test("a fixed-effort model pins the tier the backend actually accepts", () => {
    for (const model of MODELS) {
      if (!model.fixedReasoningEffort) continue;
      const row = capabilityRow(model.id);
      if (!row) throw new Error(`no capability row for ${model.id}`);

      const accepted = AGENT_REASONING_EFFORTS.filter((effort) => acceptsRequestedEffort(row, effort));

      // A pinned tier is only honest if it is the one tier on offer.
      expect({ id: model.id, accepted }).toEqual({
        id: model.id,
        accepted: [model.fixedReasoningEffort],
      });
    }
  });
});

describe("the picker offers exactly the tiers the backend accepts", () => {
  /**
   * `supportsReasoning` only says whether a control exists. Which tiers it
   * draws is the other half: GLM 5.3 drew all four bars while its row offered
   * a tier that ran as another (#2988). Every drawn tier must be one the
   * worker admits, and every admitted tier must be drawn.
   */
  test.each(
    MODELS.map((model) => [model.id, model] as const),
  )("%s draws the backend's accepted tiers and never moves a saved one up", (_id, model) => {
    const row = capabilityRow(model.id);
    if (!row) throw new Error(`no capability row for ${model.id}`);

    const accepted = AGENT_REASONING_EFFORTS.filter((effort) => acceptsRequestedEffort(row, effort));
    const drawn = reasoningLevelsFor(model.id).map((level) => level.effort);
    expect({ id: model.id, drawn }).toEqual({ id: model.id, drawn: [...accepted] });

    // A free choice sends the saved tier unchanged: one the model does not run
    // is refused by the worker and picked again, never substituted. The only
    // lowering is the trial's, and the UI lowers exactly as the worker does.
    if (reasoningControlFor(model.id) !== "selectable") return;
    for (const saved of AGENT_REASONING_EFFORTS) {
      expect({ id: model.id, saved, sent: effectiveAgentReasoningEffort(model.id, saved) }).toEqual({
        id: model.id,
        saved,
        sent: saved,
      });
      expect({ id: model.id, saved, lowered: offeredReasoningEffortAtOrBelow(model.id, saved) }).toEqual({
        id: model.id,
        saved,
        lowered: offeredEffortAtOrBelow(model.id, saved) ?? undefined,
      });
    }
  });
});

describe("reasoningControlFor is the one place the control is decided", () => {
  /**
   * The desktop selector, the mobile effort drawer and the send path all read
   * this. The mobile drawer used to branch on `fixedReasoningEffort` alone and
   * so offered every tier for a model that accepts none; this contract is what
   * stops the three surfaces disagreeing again.
   *
   * It lives here rather than beside either component because the UI lane in
   * `.github/workflows/tests.yml` excludes the `components` and `pages` areas,
   * so a test next to those components would run in no lane at all.
   */
  test.each(
    MODELS.map((model) => [model.id, model] as const),
  )("%s reports a control kind that matches what the backend accepts", (_id, model) => {
    const row = capabilityRow(model.id);
    if (!row) throw new Error(`no capability row for ${model.id}`);

    const accepted = AGENT_REASONING_EFFORTS.filter((effort) => acceptsRequestedEffort(row, effort));
    const kind = reasoningControlFor(model.id);

    if (accepted.length === 0) {
      expect({ id: model.id, kind }).toEqual({ id: model.id, kind: "none" });
    } else if (model.fixedReasoningEffort) {
      expect({ id: model.id, kind }).toEqual({ id: model.id, kind: "fixed" });
    } else {
      expect({ id: model.id, kind }).toEqual({ id: model.id, kind: "selectable" });
    }
  });

  test("the picker model that accepts no tier gets no control", () => {
    expect(reasoningControlFor("cursor/gemini-3.1-pro")).toBe("none");
    // Codex Spark 5.3 (`gpt-5.3-codex`), the other tierless model, is retired
    // from the picker: it has no row to render a control for.
    expect(MODELS.map((model) => model.id)).not.toContain("gpt-5.3-codex");
  });

  test("a model with a real axis still gets one", () => {
    expect(reasoningControlFor("gpt-5.5")).toBe("selectable");
    expect(reasoningControlFor("claude-sonnet-5")).toBe("selectable");
    expect(reasoningControlFor("moonshotai/kimi-k3")).toBe("fixed");
  });
});
