import { describe, expect, it } from "bun:test";

import { finalizeRename, resolveRename } from "../use-inline-rename";

describe("resolveRename", () => {
  it("returns the trimmed draft when it differs from the current value", () => {
    expect(resolveRename("Old name", "  New name  ")).toBe("New name");
  });

  it("returns null when the draft is empty or whitespace-only", () => {
    expect(resolveRename("Old name", "")).toBeNull();
    expect(resolveRename("Old name", "   ")).toBeNull();
  });

  it("returns null when the trimmed draft equals the current value", () => {
    expect(resolveRename("Same", "Same")).toBeNull();
    expect(resolveRename("Same", "  Same  ")).toBeNull();
  });
});

describe("finalizeRename", () => {
  it("commits the new name on a first save (Enter / blur)", () => {
    expect(finalizeRename(false, true, "Old", "New")).toBe("New");
  });

  it("cancels without committing when not saving (Escape)", () => {
    expect(finalizeRename(false, false, "Old", "New")).toBeNull();
  });

  it("is a no-op once already finished, so the unmount blur after Enter can't double-submit", () => {
    expect(finalizeRename(true, true, "Old", "New")).toBeNull();
  });

  it("commits nothing when the name is unchanged", () => {
    expect(finalizeRename(false, true, "Same", "Same")).toBeNull();
  });
});
