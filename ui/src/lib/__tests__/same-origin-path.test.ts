import { describe, expect, it } from "bun:test";
import { isSameOriginPath } from "../same-origin-path";

describe("isSameOriginPath", () => {
  it("admits an ordinary same-origin path, including one with a query and a hash", () => {
    expect(isSameOriginPath("/")).toBe(true);
    expect(isSameOriginPath("/board")).toBe(true);
    expect(isSameOriginPath("/agent-v2/abc-123?tab=files#top")).toBe(true);
  });

  it("refuses the two shapes that start with a slash but leave the origin", () => {
    // Protocol-relative, and the backslash the URL parser folds into a slash.
    expect(isSameOriginPath("//evil.example")).toBe(false);
    expect(isSameOriginPath("/\\evil.example")).toBe(false);
    expect(isSameOriginPath("///evil.example")).toBe(false);
  });

  it("refuses an absolute URL, a traversal and a bare word", () => {
    expect(isSameOriginPath("https://evil.example/board")).toBe(false);
    expect(isSameOriginPath("javascript:alert(1)")).toBe(false);
    expect(isSameOriginPath("../board")).toBe(false);
    expect(isSameOriginPath("board")).toBe(false);
    expect(isSameOriginPath("")).toBe(false);
  });
});
