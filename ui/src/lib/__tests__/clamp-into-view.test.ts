import { describe, expect, test } from "bun:test";
import { clampIntoView } from "../clamp-into-view";

// A phone's scroll area, 390 wide, scrolled 600px down, 700 tall.
const view = { left: 0, top: 600, width: 390, height: 700 };
const button = { width: 78, height: 28 };

describe("clampIntoView", () => {
  test("a point well inside the view stays where it is", () => {
    expect(clampIntoView({ left: 100, top: 900 }, button, view)).toEqual({ left: 100, top: 900 });
  });

  test("a control near the right edge moves left so it ends inside the inset", () => {
    expect(clampIntoView({ left: 322, top: 900 }, button, view)).toEqual({ left: 390 - 78 - 8, top: 900 });
  });

  test("a point below or above the visible area comes back to its edge", () => {
    expect(clampIntoView({ left: 100, top: 2000 }, button, view)).toEqual({ left: 100, top: 600 + 700 - 28 - 8 });
    expect(clampIntoView({ left: -40, top: 10 }, button, view)).toEqual({ left: 8, top: 608 });
  });

  test("a view too small for the control starts it at the near edge", () => {
    expect(clampIntoView({ left: 50, top: 50 }, button, { left: 0, top: 0, width: 60, height: 20 })).toEqual({
      left: 8,
      top: 8,
    });
  });
});
