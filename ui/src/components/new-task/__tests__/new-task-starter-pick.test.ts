import { describe, expect, test } from "bun:test";
import { resolveStarterPick } from "../new-task-starter-pick";

const TEMPLATE = "Landing page for:\n- Audience:\n- Goal:";

describe("resolveStarterPick", () => {
  test("a new badge fills its prompt and reads as pressed, also when another one was pressed", () => {
    expect(
      resolveStarterPick({ starterId: "landing", selectedStarterId: null, pickedPrompt: null, currentPrompt: "" }),
    ).toEqual({ selected: true, fill: "starter" });
    expect(
      resolveStarterPick({
        starterId: "landing",
        selectedStarterId: "deck",
        pickedPrompt: "Pitch deck for:",
        currentPrompt: "Pitch deck for: my startup",
      }),
    ).toEqual({ selected: true, fill: "starter" });
  });

  test("re-tapping the pressed badge empties an untouched template, ignoring surrounding whitespace", () => {
    expect(
      resolveStarterPick({
        starterId: "landing",
        selectedStarterId: "landing",
        pickedPrompt: TEMPLATE,
        currentPrompt: `${TEMPLATE}\n`,
      }),
    ).toEqual({ selected: false, fill: "empty" });
  });

  test("re-tapping after the brief changed keeps it, however it was written (typed, dictated, pasted)", () => {
    expect(
      resolveStarterPick({
        starterId: "landing",
        selectedStarterId: "landing",
        pickedPrompt: TEMPLATE,
        currentPrompt: `${TEMPLATE} founders who bootstrap`,
      }),
    ).toEqual({ selected: false, fill: "keep" });
  });

  test("with no recorded template, a re-tap never empties the prompt", () => {
    expect(
      resolveStarterPick({ starterId: "landing", selectedStarterId: "landing", pickedPrompt: null, currentPrompt: "" }),
    ).toEqual({ selected: false, fill: "keep" });
  });
});
