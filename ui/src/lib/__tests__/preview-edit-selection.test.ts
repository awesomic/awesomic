import { describe, expect, it } from "bun:test";
import { capabilitiesFor } from "../preview-edit-selection";

describe("capabilitiesFor", () => {
  it("text-bearing element gets typography + appearance", () => {
    expect(capabilitiesFor("Hello")).toEqual(["typography", "appearance"]);
  });

  it("empty / whitespace-only text gets appearance only", () => {
    expect(capabilitiesFor("")).toEqual(["appearance"]);
    expect(capabilitiesFor("   \n ")).toEqual(["appearance"]);
  });

  it("null / undefined text gets appearance only", () => {
    expect(capabilitiesFor(null)).toEqual(["appearance"]);
    expect(capabilitiesFor(undefined)).toEqual(["appearance"]);
  });
});
