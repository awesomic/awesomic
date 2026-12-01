import { describe, expect, test } from "bun:test";
import { hasStudioBackEntry } from "../studio-back-navigation";

describe("hasStudioBackEntry", () => {
  test("accepts only a positive React Router browser-history index", () => {
    expect(hasStudioBackEntry({ idx: 1 })).toBe(true);
    expect(hasStudioBackEntry({ idx: 4 })).toBe(true);
    expect(hasStudioBackEntry({ idx: 0 })).toBe(false);
    expect(hasStudioBackEntry({ idx: -1 })).toBe(false);
  });

  test("fails safely for absent or malformed browser history state", () => {
    expect(hasStudioBackEntry(null)).toBe(false);
    expect(hasStudioBackEntry(undefined)).toBe(false);
    expect(hasStudioBackEntry({})).toBe(false);
    expect(hasStudioBackEntry({ idx: "1" })).toBe(false);
    expect(hasStudioBackEntry({ idx: Number.NaN })).toBe(false);
  });
});
