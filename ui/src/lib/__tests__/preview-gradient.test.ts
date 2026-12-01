import { describe, expect, it } from "bun:test";
import {
  DEFAULT_GRADIENT,
  type Gradient,
  isGradientValue,
  parseGradient,
  serializeGradient,
} from "../preview-gradient";

describe("isGradientValue", () => {
  it("detects gradient values", () => {
    expect(isGradientValue("linear-gradient(90deg, #fff, #000)")).toBe(true);
    expect(isGradientValue("radial-gradient(circle, #fff, #000)")).toBe(true);
    expect(isGradientValue("conic-gradient(#fff, #000)")).toBe(true);
  });
  it("rejects solid / none", () => {
    expect(isGradientValue("#ffffff")).toBe(false);
    expect(isGradientValue("rgb(0, 0, 0)")).toBe(false);
    expect(isGradientValue("none")).toBe(false);
  });
});

describe("parseGradient", () => {
  it("parses a linear gradient with explicit angle + percentage stops", () => {
    expect(parseGradient("linear-gradient(45deg, #ff0000 0%, #0000ff 100%)")).toEqual({
      type: "linear",
      angle: 45,
      stops: [
        { color: "#ff0000", position: 0 },
        { color: "#0000ff", position: 100 },
      ],
    });
  });

  it("keeps rgba stops intact (commas inside parens don't split)", () => {
    const g = parseGradient("linear-gradient(90deg, rgba(255, 0, 0, 0.5) 0%, rgb(0, 0, 255) 100%)");
    expect(g?.stops).toEqual([
      { color: "rgba(255, 0, 0, 0.5)", position: 0 },
      { color: "rgb(0, 0, 255)", position: 100 },
    ]);
  });

  it("maps keyword directions to degrees", () => {
    expect(parseGradient("linear-gradient(to right, #000 0%, #fff 100%)")?.angle).toBe(90);
    expect(parseGradient("linear-gradient(to top, #000 0%, #fff 100%)")?.angle).toBe(0);
  });

  it("defaults the angle to 90 when none is given", () => {
    expect(parseGradient("linear-gradient(#000 0%, #fff 100%)")?.angle).toBe(90);
  });

  it("distributes positions when stops omit them", () => {
    expect(parseGradient("linear-gradient(90deg, red, lime, blue)")?.stops).toEqual([
      { color: "red", position: 0 },
      { color: "lime", position: 50 },
      { color: "blue", position: 100 },
    ]);
  });

  it("parses a radial gradient and drops the shape segment", () => {
    expect(parseGradient("radial-gradient(circle at center, #000 0%, #fff 100%)")).toEqual({
      type: "radial",
      angle: 0,
      stops: [
        { color: "#000", position: 0 },
        { color: "#fff", position: 100 },
      ],
    });
  });

  it("parses a radial gradient with no shape prefix", () => {
    expect(parseGradient("radial-gradient(#000 0%, #fff 100%)")?.stops.length).toBe(2);
  });

  it("returns null for non-gradients and single-stop gradients", () => {
    expect(parseGradient("#ffffff")).toBeNull();
    expect(parseGradient("none")).toBeNull();
    expect(parseGradient("linear-gradient(90deg, #fff 0%)")).toBeNull();
  });
});

describe("serializeGradient", () => {
  it("serializes a linear gradient", () => {
    expect(serializeGradient(DEFAULT_GRADIENT)).toBe("linear-gradient(90deg, #000000 0%, #ffffff 100%)");
  });
  it("serializes a radial gradient (circle)", () => {
    const g: Gradient = { type: "radial", angle: 0, stops: DEFAULT_GRADIENT.stops };
    expect(serializeGradient(g)).toBe("radial-gradient(circle, #000000 0%, #ffffff 100%)");
  });
  it("sorts stops by position so out-of-order stays visible", () => {
    const g: Gradient = {
      type: "linear",
      angle: 90,
      stops: [
        { color: "#000000", position: 0 },
        { color: "#ff0000", position: 100 },
        { color: "#00ff00", position: 50 },
      ],
    };
    expect(serializeGradient(g)).toBe("linear-gradient(90deg, #000000 0%, #00ff00 50%, #ff0000 100%)");
  });
  it("round-trips through parse", () => {
    const css = serializeGradient({
      type: "linear",
      angle: 30,
      stops: [
        { color: "#123456", position: 10 },
        { color: "#abcdef", position: 90 },
      ],
    });
    expect(parseGradient(css)).toEqual({
      type: "linear",
      angle: 30,
      stops: [
        { color: "#123456", position: 10 },
        { color: "#abcdef", position: 90 },
      ],
    });
  });
});
