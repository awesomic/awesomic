import { describe, expect, it } from "bun:test";
import { cn } from "../cn";

describe("cn", () => {
  it("joins class strings", () => {
    expect(cn("a", "b")).toBe("a b");
  });

  it("resolves tailwind conflicts (last wins)", () => {
    expect(cn("p-2", "p-4")).toBe("p-4");
  });

  it("handles conditional values", () => {
    expect(cn("a", false && "b", null, undefined, "c")).toBe("a c");
  });

  it("flattens arrays of class values", () => {
    expect(cn(["a", "b"], { c: true, d: false })).toBe("a b c");
  });
});
