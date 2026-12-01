import { describe, expect, it } from "bun:test";
import { projectDetailsPatch } from "../project-details-patch";

const SAVED = {
  name: "Launch plan",
  description: "Lists",
  visibility: "team",
  defaultAccess: "edit",
} as const;

describe("projectDetailsPatch", () => {
  it("sends only the description when an editor changes the description", () => {
    // Sending the unchanged sharing fields made the server refuse the whole save,
    // because only an owner may change visibility or default access.
    expect(projectDetailsPatch(SAVED, { ...SAVED, description: "New lists" })).toEqual({ description: "New lists" });
  });

  it("sends the name alone when only the name changed", () => {
    expect(projectDetailsPatch(SAVED, { ...SAVED, name: "Launch plan 2" })).toEqual({ name: "Launch plan 2" });
  });

  it("clears the description with null", () => {
    expect(projectDetailsPatch(SAVED, { ...SAVED, description: null })).toEqual({ description: null });
  });

  it("sends sharing fields only when they changed", () => {
    expect(projectDetailsPatch(SAVED, { ...SAVED, visibility: "private", defaultAccess: "view" })).toEqual({
      visibility: "private",
      defaultAccess: "view",
    });
  });

  it("is empty when nothing changed", () => {
    expect(projectDetailsPatch(SAVED, { ...SAVED })).toEqual({});
  });
});
