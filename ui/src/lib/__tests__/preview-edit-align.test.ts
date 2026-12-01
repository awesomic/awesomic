import { describe, expect, it } from "bun:test";
import { alignToMargins, type BlockAlign, detectBlockAlign } from "../preview-edit-align";

describe("alignToMargins", () => {
  it("maps left to a right-auto pair", () => {
    expect(alignToMargins("left")).toEqual({ marginLeft: "0px", marginRight: "auto" });
  });
  it("maps center to both-auto", () => {
    expect(alignToMargins("center")).toEqual({ marginLeft: "auto", marginRight: "auto" });
  });
  it("maps right to a left-auto pair", () => {
    expect(alignToMargins("right")).toEqual({ marginLeft: "auto", marginRight: "0px" });
  });
});

describe("detectBlockAlign — exact (literal auto, what the editor writes)", () => {
  it("both auto → center", () => {
    expect(detectBlockAlign("auto", "auto")).toBe("center");
  });
  it("left auto only → right", () => {
    expect(detectBlockAlign("auto", "0px")).toBe("right");
  });
  it("right auto only → left", () => {
    expect(detectBlockAlign("0px", "auto")).toBe("left");
  });
  it("round-trips every alignment through alignToMargins", () => {
    for (const a of ["left", "center", "right"] as BlockAlign[]) {
      const m = alignToMargins(a);
      expect(detectBlockAlign(m.marginLeft, m.marginRight)).toBe(a);
    }
  });
});

describe("detectBlockAlign — heuristic (resolved px from computed style)", () => {
  it("zero margins → left", () => {
    expect(detectBlockAlign("0px", "0px")).toBe("left");
  });
  it("near-equal positive margins → center", () => {
    expect(detectBlockAlign("220px", "220px")).toBe("center");
    expect(detectBlockAlign("221px", "220px")).toBe("center");
  });
  it("heavier left margin → right", () => {
    expect(detectBlockAlign("440px", "0px")).toBe("right");
  });
  it("heavier right margin → left", () => {
    expect(detectBlockAlign("0px", "440px")).toBe("left");
  });
  it("empty / unparseable → left", () => {
    expect(detectBlockAlign("", "")).toBe("left");
    expect(detectBlockAlign("normal", "normal")).toBe("left");
  });
});
