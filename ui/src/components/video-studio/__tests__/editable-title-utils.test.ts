import { describe, expect, it } from "bun:test";
import { commitTitle } from "../editable-title-utils";

describe("commitTitle", () => {
  it("returns the trimmed draft when it differs from the current title", () => {
    expect(commitTitle("Untitled Video", "Spring Launch")).toBe("Spring Launch");
  });

  it("trims surrounding whitespace before saving", () => {
    expect(commitTitle("Untitled Video", "  Spring Launch  ")).toBe("Spring Launch");
  });

  it("returns null when the draft is empty or whitespace (no-op, keep current)", () => {
    expect(commitTitle("Untitled Video", "")).toBeNull();
    expect(commitTitle("Untitled Video", "   ")).toBeNull();
  });

  it("returns null when the trimmed draft equals the current title (no-op)", () => {
    expect(commitTitle("Spring Launch", "Spring Launch")).toBeNull();
    expect(commitTitle("Spring Launch", "  Spring Launch  ")).toBeNull();
  });
});
