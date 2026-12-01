import { describe, expect, it } from "bun:test";
import { isMinHeightProperty, transformInlineCssText, vhToPx } from "../iframe-vh-fix";

const REF = 900;

describe("iframe-vh-fix", () => {
  describe("vhToPx", () => {
    it("replaces vh with ref-scaled px", () => {
      expect(vhToPx("50vh", REF)).toBe("450px");
      expect(vhToPx("100vh", REF)).toBe("900px");
    });

    it("handles fractional and multiple units", () => {
      expect(vhToPx("12.5vh", REF)).toBe("112.5px");
      expect(vhToPx("calc(100vh - 50px)", REF)).toBe("calc(900px - 50px)");
    });

    it("replaces dvh/svh/lvh", () => {
      expect(vhToPx("50dvh", REF)).toBe("450px");
      expect(vhToPx("25svh", REF)).toBe("225px");
      expect(vhToPx("75lvh", REF)).toBe("675px");
    });

    it("leaves unrelated values alone", () => {
      expect(vhToPx("100px", REF)).toBe("100px");
      expect(vhToPx("50%", REF)).toBe("50%");
    });
  });

  describe("transformInlineCssText", () => {
    it("collapses min-height:*vh to 0", () => {
      expect(transformInlineCssText("min-height: 100vh", REF)).toBe("min-height:0");
    });

    it("collapses min-height even with calc expression", () => {
      expect(transformInlineCssText("min-height: calc(100vh - 50px)", REF)).toBe("min-height:0");
    });

    it("collapses min-height when it is one of several properties", () => {
      expect(transformInlineCssText("color: red; min-height: 100vh; padding: 10px", REF)).toBe(
        "color: red; min-height:0; padding: 10px",
      );
    });

    it("preserves non-min-height vh values while collapsing min-height", () => {
      expect(transformInlineCssText("min-height: 100vh; height: 50vh", REF)).toBe("min-height:0; height: 450px");
    });

    it("handles min-height without trailing semicolon", () => {
      expect(transformInlineCssText("color: red; min-height: 100vh", REF)).toBe("color: red; min-height:0");
    });

    it("also collapses min-block-size", () => {
      expect(transformInlineCssText("min-block-size: 100vh", REF)).toBe("min-block-size:0");
    });

    it("leaves max-height:*vh alone (converts via vh→px)", () => {
      expect(transformInlineCssText("max-height: 100vh", REF)).toBe("max-height: 900px");
    });

    it("leaves plain min-height:Xpx untouched", () => {
      expect(transformInlineCssText("min-height: 400px", REF)).toBe("min-height: 400px");
    });
  });

  describe("isMinHeightProperty", () => {
    it("matches min-height and min-block-size", () => {
      expect(isMinHeightProperty("min-height")).toBe(true);
      expect(isMinHeightProperty("min-block-size")).toBe(true);
    });

    it("rejects other properties", () => {
      expect(isMinHeightProperty("height")).toBe(false);
      expect(isMinHeightProperty("max-height")).toBe(false);
      expect(isMinHeightProperty("min-width")).toBe(false);
    });
  });
});
