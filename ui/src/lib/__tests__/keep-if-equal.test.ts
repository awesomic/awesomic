import { describe, expect, test } from "bun:test";
import { jsonEqual, keepIfEqual } from "../keep-if-equal";

describe("jsonEqual", () => {
  test("compares parsed API data by value, all the way down", () => {
    expect(jsonEqual({ id: "a", tags: ["x"], meta: { size: 1 } }, { id: "a", tags: ["x"], meta: { size: 1 } })).toBe(
      true,
    );
    expect(jsonEqual({ id: "a", meta: { size: 1 } }, { id: "a", meta: { size: 2 } })).toBe(false);
    expect(jsonEqual([1, 2], [2, 1])).toBe(false);
    expect(jsonEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(jsonEqual([], {})).toBe(false);
    expect(jsonEqual(null, {})).toBe(false);
  });
});

describe("keepIfEqual", () => {
  test("keeps the previous reference when a refetch returned the same data", () => {
    const previous = [{ id: "a", path: "index.html" }];
    expect(keepIfEqual(previous, [{ id: "a", path: "index.html" }])).toBe(previous);
  });

  test("takes the new value when anything changed", () => {
    const next = [{ id: "a", path: "about.html" }];
    expect(keepIfEqual([{ id: "a", path: "index.html" }], next)).toBe(next);
  });
});
