import { describe, expect, it } from "bun:test";
import { type Paint, paintFromComputed, paintPreviewValue, paintToDecls } from "../preview-paint";

const GRAD = "linear-gradient(90deg, #000000 0%, #ffffff 100%)";

describe("paintFromComputed", () => {
  it("fill: reads a solid background color", () => {
    expect(paintFromComputed({ backgroundColor: "rgb(255, 0, 0)", backgroundImage: "none" }, "fill")).toEqual({
      kind: "solid",
      color: "rgb(255, 0, 0)",
    });
  });

  it("fill: reads a background-image gradient", () => {
    const p = paintFromComputed({ backgroundImage: GRAD }, "fill");
    expect(p.kind).toBe("gradient");
  });

  it("text: reads the solid color when there is no text-clip", () => {
    expect(paintFromComputed({ color: "rgb(1, 2, 3)", backgroundImage: GRAD }, "text")).toEqual({
      kind: "solid",
      color: "rgb(1, 2, 3)",
    });
  });

  it("text: reads a gradient only when background-clip is text", () => {
    const p = paintFromComputed({ backgroundImage: GRAD, WebkitBackgroundClip: "text" }, "text");
    expect(p.kind).toBe("gradient");
  });
});

describe("paintToDecls", () => {
  it("fill solid resets the image", () => {
    expect(paintToDecls({ kind: "solid", color: "#f00" }, "fill")).toEqual([
      { property: "backgroundColor", value: "#f00" },
      { property: "backgroundImage", value: "none" },
    ]);
  });

  it("fill gradient writes only background-image", () => {
    const paint: Paint = {
      kind: "gradient",
      gradient: {
        type: "linear",
        angle: 90,
        stops: [
          { color: "#000000", position: 0 },
          { color: "#ffffff", position: 100 },
        ],
      },
    };
    expect(paintToDecls(paint, "fill")).toEqual([{ property: "backgroundImage", value: GRAD }]);
  });

  it("text gradient applies the background-clip:text trick", () => {
    const paint: Paint = {
      kind: "gradient",
      gradient: {
        type: "linear",
        angle: 90,
        stops: [
          { color: "#000000", position: 0 },
          { color: "#ffffff", position: 100 },
        ],
      },
    };
    const decls = paintToDecls(paint, "text");
    expect(decls).toContainEqual({ property: "WebkitBackgroundClip", value: "text" });
    expect(decls).toContainEqual({ property: "backgroundClip", value: "text" });
    expect(decls).toContainEqual({ property: "WebkitTextFillColor", value: "transparent" });
    expect(decls).toContainEqual({ property: "color", value: "transparent" });
    expect(decls).toContainEqual({ property: "backgroundImage", value: GRAD });
  });

  it("text solid resets the clip trick", () => {
    const decls = paintToDecls({ kind: "solid", color: "#0f0" }, "text");
    expect(decls).toContainEqual({ property: "color", value: "#0f0" });
    expect(decls).toContainEqual({ property: "backgroundImage", value: "none" });
    expect(decls).toContainEqual({ property: "WebkitBackgroundClip", value: "border-box" });
    expect(decls).toContainEqual({ property: "WebkitTextFillColor", value: "currentcolor" });
  });
});

describe("paintPreviewValue", () => {
  it("solid → the color, gradient → the css gradient", () => {
    expect(paintPreviewValue({ kind: "solid", color: "#abc" })).toBe("#abc");
    expect(
      paintPreviewValue({
        kind: "gradient",
        gradient: {
          type: "linear",
          angle: 90,
          stops: [
            { color: "#000000", position: 0 },
            { color: "#ffffff", position: 100 },
          ],
        },
      }),
    ).toBe(GRAD);
  });
});
