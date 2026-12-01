import { describe, expect, it } from "bun:test";
import { composeTransform, IDENTITY_TRANSFORM, parseTransform } from "../preview-edit-transform";

describe("parseTransform", () => {
  it("parses the authored translate + rotate form", () => {
    expect(parseTransform("translate(10px, 20px) rotate(15deg)")).toEqual({ x: 10, y: 20, rotate: 15 });
  });

  it("treats null/empty/none as identity", () => {
    expect(parseTransform(null)).toEqual(IDENTITY_TRANSFORM);
    expect(parseTransform("")).toEqual(IDENTITY_TRANSFORM);
    expect(parseTransform("none")).toEqual(IDENTITY_TRANSFORM);
  });

  it("parses negatives and decimals", () => {
    expect(parseTransform("translate(-5.5px, -0.5px) rotate(-90deg)")).toEqual({ x: -5.5, y: -0.5, rotate: -90 });
  });

  it("parses a single-arg translate (y defaults to 0)", () => {
    expect(parseTransform("translate(12px)")).toEqual({ x: 12, y: 0, rotate: 0 });
  });

  it("parses translateX / translateY", () => {
    expect(parseTransform("translateX(8px)")).toEqual({ x: 8, y: 0, rotate: 0 });
    expect(parseTransform("translateY(9px)")).toEqual({ x: 0, y: 9, rotate: 0 });
  });

  it("parses rotate alone", () => {
    expect(parseTransform("rotate(45deg)")).toEqual({ x: 0, y: 0, rotate: 45 });
  });

  it("falls back to identity on an unparseable matrix", () => {
    expect(parseTransform("matrix(1, 0, 0, 1, 0, 0)")).toEqual(IDENTITY_TRANSFORM);
  });
});

describe("composeTransform", () => {
  it("emits only the non-zero parts", () => {
    expect(composeTransform({ x: 10, y: 20, rotate: 15 })).toBe("translate(10px, 20px) rotate(15deg)");
    expect(composeTransform({ x: 10, y: 0, rotate: 0 })).toBe("translate(10px, 0px)");
    expect(composeTransform({ x: 0, y: 0, rotate: 30 })).toBe("rotate(30deg)");
  });

  it("returns none when all parts are zero", () => {
    expect(composeTransform(IDENTITY_TRANSFORM)).toBe("none");
  });

  it("round-trips a full transform", () => {
    const t = { x: -4, y: 7, rotate: -12 };
    expect(parseTransform(composeTransform(t))).toEqual(t);
  });
});
