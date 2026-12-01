import { describe, expect, it } from "bun:test";
import { contextualBackPath, isContextualSource } from "../contextual-back";

describe("isContextualSource", () => {
  it("accepts task/agent-v2/project/recents paths", () => {
    expect(isContextualSource("/tasks/abc")).toBe(true);
    expect(isContextualSource("/agent-v2/abc")).toBe(true);
    expect(isContextualSource("/projects/abc")).toBe(true);
    expect(isContextualSource("/recents")).toBe(true);
  });

  it("rejects non-contextual or non-string sources", () => {
    expect(isContextualSource("/skills")).toBe(false);
    expect(isContextualSource("/agent-tools")).toBe(false);
    expect(isContextualSource(null)).toBe(false);
    expect(isContextualSource(undefined)).toBe(false);
    expect(isContextualSource(42)).toBe(false);
  });
});

describe("contextualBackPath", () => {
  it("returns the from path when contextual", () => {
    expect(contextualBackPath({ from: "/tasks/abc" })).toBe("/tasks/abc");
  });

  it("returns null when missing or non-contextual", () => {
    expect(contextualBackPath({ from: "/skills" })).toBeNull();
    expect(contextualBackPath(null)).toBeNull();
    expect(contextualBackPath({})).toBeNull();
  });
});
