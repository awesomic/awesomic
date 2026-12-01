/**
 * The picker and the worker each decide whether a person's saved toggles switch
 * a model off. The worker's answer gates `run_agent` and provider selection, the
 * picker's decides what is shown, so a model the picker hides must never be one
 * the worker starts. When only the picker carried a retired model's "off" to its
 * successor, a person who hid Fable 5.1 saw Fable 5.2 hidden while `run_agent`
 * still started it.
 *
 * Both sides read the same data (the catalog's successors and
 * `sequentialRetirements`); this test pins the logic: every on/off/absent mix of
 * each successor's retired predecessors gets the same answer from both.
 */
import { describe, expect, test } from "bun:test";
import { CAPABILITY_ROWS, isModelSwitchedOff } from "../../../../worker-engine/src/agent/model-capabilities/catalog.ts";
import { isAgentModelEnabled, normalizeAgentModelToggles } from "../agent-model-toggles";
import { AGENT_MODEL_OPTIONS, AGENT_PROVIDERS } from "../agent-models";

const PICKER_IDS = new Set<string>(AGENT_MODEL_OPTIONS.map((option) => option.id));

/** Every saved shape over `ids`: each id absent, or stored off. (Only "off" is ever stored.) */
function savedShapes(ids: readonly string[]): Record<string, boolean>[] {
  return ids.reduce<Record<string, boolean>[]>(
    (shapes, id) => shapes.flatMap((shape) => [shape, { ...shape, [id]: false }]),
    [{}],
  );
}

describe("retired-model toggle carry-over parity", () => {
  // Only providers this edition offers: the picker shows no other provider's models.
  const offered = new Set<string>(AGENT_PROVIDERS.map((entry) => entry.id));
  const successors = [
    ...new Set(CAPABILITY_ROWS.flatMap((row) => (row.successor && offered.has(row.provider) ? [row.successor] : []))),
  ];

  test("covers every successor the picker offers", () => {
    expect(successors.length).toBeGreaterThan(0);
    for (const successor of successors) expect(PICKER_IDS.has(successor)).toBe(true);
  });

  test.each(successors)("the picker and the worker agree on %s for every saved shape", (successor) => {
    const predecessors = CAPABILITY_ROWS.filter((row) => row.successor === successor).map((row) => row.id);
    for (const models of savedShapes([...predecessors, successor])) {
      const picker = isAgentModelEnabled(normalizeAgentModelToggles({ providers: {}, models }), successor);
      expect({ models, enabled: picker }).toEqual({ models, enabled: !isModelSwitchedOff(models, successor) });
    }
  });
});
