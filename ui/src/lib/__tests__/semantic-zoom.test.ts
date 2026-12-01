import { describe, expect, it } from "bun:test";
import { resolveSemanticZoomBand } from "../semantic-zoom";

describe("resolveSemanticZoomBand", () => {
  it("returns 'far' for the extreme-out band", () => {
    expect(resolveSemanticZoomBand(0.05)).toBe("far");
    expect(resolveSemanticZoomBand(0.1)).toBe("far");
    expect(resolveSemanticZoomBand(0.15)).toBe("far");
  });

  it("returns 'distant' between 0.15 and 0.5", () => {
    expect(resolveSemanticZoomBand(0.2)).toBe("distant");
    expect(resolveSemanticZoomBand(0.5)).toBe("distant");
  });

  it("returns 'default' around 1×", () => {
    expect(resolveSemanticZoomBand(0.75)).toBe("default");
    expect(resolveSemanticZoomBand(1)).toBe("default");
    expect(resolveSemanticZoomBand(1.5)).toBe("default");
  });

  it("returns 'focus' between 1.5 and 3", () => {
    expect(resolveSemanticZoomBand(2)).toBe("focus");
    expect(resolveSemanticZoomBand(3)).toBe("focus");
  });

  it("returns 'close' at extreme zoom-in", () => {
    expect(resolveSemanticZoomBand(5)).toBe("close");
    expect(resolveSemanticZoomBand(10)).toBe("close");
  });
});
