import { describe, expect, it } from "bun:test";
import { cssColorToHex, formatCssColor, parseCssColor, rgbaToHex6 } from "../preview-color";

describe("cssColorToHex", () => {
  it("passes through a 6-digit hex", () => {
    expect(cssColorToHex("#ab12ef")).toBe("#ab12ef");
  });

  it("expands a 3-digit hex", () => {
    expect(cssColorToHex("#f0a")).toBe("#ff00aa");
  });

  it("converts rgb() and rgba() (dropping alpha)", () => {
    expect(cssColorToHex("rgb(255, 0, 0)")).toBe("#ff0000");
    expect(cssColorToHex("rgba(0, 128, 255, 0.5)")).toBe("#0080ff");
  });

  it("maps common named colors", () => {
    expect(cssColorToHex("white")).toBe("#ffffff");
    expect(cssColorToHex("BLACK")).toBe("#000000");
  });

  it("falls back to black for empty or unknown values", () => {
    expect(cssColorToHex(undefined)).toBe("#000000");
    expect(cssColorToHex("")).toBe("#000000");
    expect(cssColorToHex("weird-value")).toBe("#000000");
  });
});

describe("parseCssColor", () => {
  it("parses hex with alpha", () => {
    expect(parseCssColor("#ff000080")).toEqual({ r: 255, g: 0, b: 0, a: 128 / 255 });
  });

  it("parses rgba", () => {
    expect(parseCssColor("rgba(10, 20, 30, 0.5)")).toEqual({ r: 10, g: 20, b: 30, a: 0.5 });
  });

  it("defaults alpha to 1 for opaque forms", () => {
    expect(parseCssColor("#00ff00").a).toBe(1);
    expect(parseCssColor("rgb(0, 255, 0)").a).toBe(1);
  });
});

describe("formatCssColor", () => {
  it("emits hex when opaque", () => {
    expect(formatCssColor({ r: 255, g: 0, b: 0, a: 1 })).toBe("#ff0000");
  });

  it("emits rgba when translucent", () => {
    expect(formatCssColor({ r: 0, g: 128, b: 255, a: 0.5 })).toBe("rgba(0, 128, 255, 0.5)");
  });

  it("round-trips through parseCssColor", () => {
    expect(parseCssColor(formatCssColor({ r: 12, g: 34, b: 56, a: 0.4 }))).toEqual({ r: 12, g: 34, b: 56, a: 0.4 });
  });
});

describe("rgbaToHex6", () => {
  it("ignores alpha", () => {
    expect(rgbaToHex6({ r: 255, g: 255, b: 255, a: 0.2 })).toBe("#ffffff");
  });
});
