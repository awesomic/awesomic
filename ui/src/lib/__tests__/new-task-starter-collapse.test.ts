import { describe, expect, test } from "bun:test";
import {
  collapsedStarterCount,
  collapseStarters,
  DESKTOP_COLLAPSED,
  NARROW_COLLAPSED,
  NARROW_COLUMN_MAX_PX,
} from "../new-task-starter-collapse";

const types = Array.from({ length: 22 }, (_, index) => `type-${index + 1}`);

describe("Talent starter collapse", () => {
  test("a wide hero column shows 10 badges collapsed, a narrow one 4", () => {
    expect(collapsedStarterCount(NARROW_COLUMN_MAX_PX)).toBe(DESKTOP_COLLAPSED);
    expect(collapsedStarterCount(NARROW_COLUMN_MAX_PX - 1)).toBe(NARROW_COLLAPSED);
    expect([DESKTOP_COLLAPSED, NARROW_COLLAPSED]).toEqual([10, 4]);
  });

  test("collapsed keeps the first badges in order and counts the rest; expanded or short shows all", () => {
    expect(collapseStarters(types, 10, false)).toEqual({ visible: types.slice(0, 10), hiddenCount: 12 });
    expect(collapseStarters(types, 4, false).hiddenCount).toBe(18);
    expect(collapseStarters(types, 10, true)).toEqual({ visible: types, hiddenCount: 0 });
    expect(collapseStarters(types.slice(0, 4), 10, false)).toEqual({ visible: types.slice(0, 4), hiddenCount: 0 });
  });
});
