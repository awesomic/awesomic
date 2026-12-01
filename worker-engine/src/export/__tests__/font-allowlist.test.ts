import { describe, expect, test } from "bun:test";
import { DEFAULT_PPT_FONT, isAllowedFont, PPT_SAFE_FONTS, resolveSafeFont } from "../font-allowlist.ts";

describe("PPT_SAFE_FONTS", () => {
  test("9 fonts, all unique", () => {
    expect(PPT_SAFE_FONTS).toHaveLength(9);
    expect(new Set(PPT_SAFE_FONTS).size).toBe(9);
  });
  test("DEFAULT_PPT_FONT is in the allowlist", () => {
    expect(PPT_SAFE_FONTS).toContain(DEFAULT_PPT_FONT);
  });
  test("Calibri is the default (PowerPoint's own default)", () => {
    expect(DEFAULT_PPT_FONT).toBe("Calibri");
  });
});

describe("resolveSafeFont", () => {
  test("nullish/empty → default", () => {
    expect(resolveSafeFont(null)).toBe("Calibri");
    expect(resolveSafeFont(undefined)).toBe("Calibri");
    expect(resolveSafeFont("")).toBe("Calibri");
  });
  test("exact allowlist match", () => {
    expect(resolveSafeFont("Arial")).toBe("Arial");
    expect(resolveSafeFont("Georgia")).toBe("Georgia");
  });
  test("case-insensitive match returns canonical casing", () => {
    expect(resolveSafeFont("arial")).toBe("Arial");
    expect(resolveSafeFont("TIMES NEW ROMAN")).toBe("Times New Roman");
  });
  test("CSS stack — picks first allowlisted token", () => {
    expect(resolveSafeFont("Arial, sans-serif")).toBe("Arial");
    expect(resolveSafeFont("Inter, Calibri, sans-serif")).toBe("Calibri");
    expect(resolveSafeFont('"Helvetica Neue", Arial, sans-serif')).toBe("Arial");
  });
  test("no allowlisted token → default", () => {
    expect(resolveSafeFont("Inter, sans-serif")).toBe("Calibri");
    expect(resolveSafeFont("Comic Sans MS")).toBe("Calibri");
  });
});

describe("isAllowedFont", () => {
  test("true for allowlisted (case-insensitive, first token)", () => {
    expect(isAllowedFont("Arial")).toBe(true);
    expect(isAllowedFont("arial, sans-serif")).toBe(true);
    expect(isAllowedFont('"Times New Roman"')).toBe(true);
  });
  test("false for unknown / nullish", () => {
    expect(isAllowedFont(null)).toBe(false);
    expect(isAllowedFont(undefined)).toBe(false);
    expect(isAllowedFont("")).toBe(false);
    expect(isAllowedFont("Inter")).toBe(false);
    expect(isAllowedFont("Comic Sans MS")).toBe(false);
  });
});
