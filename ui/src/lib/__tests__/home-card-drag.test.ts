import { describe, expect, test } from "bun:test";
import type { HomeResponse, HomeTask } from "@/api/home";
import type { HumanMoveOption } from "@/api/human-task";
import { cardDropOutcome, dropEffect, landedCardState, previewOrigin, startsCardDrag } from "../home-card-drag";

describe("startsCardDrag", () => {
  test("a mouse press on the card body can start a drag", () => {
    expect(startsCardDrag({ pointerType: "mouse", onControl: false })).toBe(true);
  });

  test("a finger or a pen on the card scrolls the board instead of dragging it", () => {
    // Phones and tablets keep native scrolling, and a pen on a touch screen would be taken for a
    // scroll mid-drag; "Move to" in the menu is the path for both.
    expect(startsCardDrag({ pointerType: "touch", onControl: false })).toBe(false);
    expect(startsCardDrag({ pointerType: "pen", onControl: false })).toBe(false);
  });

  test("a press on one of the card's own controls never starts a drag", () => {
    // The "…" menu keeps its own click.
    expect(startsCardDrag({ pointerType: "mouse", onControl: true })).toBe(false);
  });
});

describe("previewOrigin", () => {
  test("keeps the card under the pointer exactly where it was grabbed", () => {
    // Grabbed 30px right and 12px down from the card's corner; the preview's corner
    // follows the pointer by the same offset so the card does not jump on pickup.
    expect(previewOrigin({ x: 30, y: 12 }, { x: 500, y: 300 })).toEqual({ x: 470, y: 288 });
  });
});

describe("cardDropOutcome", () => {
  const allowed: HumanMoveOption = { allowed: true, reasonCode: null };
  const refused: HumanMoveOption = { allowed: false, reasonCode: "no_slot", reason: "No free slot." };
  const finish: HumanMoveOption = {
    allowed: false,
    reasonCode: "finish_flow_required",
    reason: "Finish the task by rating the talent.",
  };

  test("an allowed column lands the card there", () => {
    expect(cardDropOutcome("active", "on_hold", allowed)).toBe("land");
  });

  test("Done that opens the rating dialog lands the card too", () => {
    // The card waits in Done while the dialog is open, so it settles there.
    expect(cardDropOutcome("active", "done", finish)).toBe("land");
  });

  test("a refused column sends the card back and still reports the refusal", () => {
    expect(cardDropOutcome("active", "on_hold", refused)).toBe("refuse");
  });

  test("a release outside every column, on its own column, or without an answer returns the card", () => {
    expect(cardDropOutcome("active", null, allowed)).toBe("return");
    expect(cardDropOutcome("active", "active", allowed)).toBe("return");
    expect(cardDropOutcome("active", "done", undefined)).toBe("return");
  });
});

describe("landedCardState", () => {
  const page = (ids: string[]) => ({
    items: ids.map((id) => ({ id }) as HomeTask),
    total: ids.length,
    nextCursor: null,
  });
  const board = (onHold: string[], active: string[], done: string[]) =>
    ({ onHold: page(onHold), active: page(active), done: page(done) }) as unknown as HomeResponse["columns"];

  test("held once the board shows the card where it landed", () => {
    expect(landedCardState({ taskId: "a", column: "done" }, board([], [], ["a"]))).toBe("held");
  });

  test("returned when the card shows up in another column (refused, or rating cancelled)", () => {
    expect(landedCardState({ taskId: "a", column: "done" }, board([], ["a"], []))).toBe("returned");
  });

  test("unknown while the card is in no column the board has loaded", () => {
    expect(landedCardState({ taskId: "a", column: "done" }, board([], [], []))).toBe("unknown");
  });
});

describe("dropEffect", () => {
  test("a landing moves the card and is remembered, in case it comes back", () => {
    expect(dropEffect("land")).toEqual({ requestMove: true, landed: true });
  });

  test("a refused column still asks, so the customer reads the reason, but nothing landed", () => {
    expect(dropEffect("refuse")).toEqual({ requestMove: true, landed: false });
  });

  test("a release on its own column, outside every column or without an answer asks nothing", () => {
    expect(dropEffect("return")).toEqual({ requestMove: false, landed: false });
  });
});
