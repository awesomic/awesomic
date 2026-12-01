import { describe, expect, test } from "bun:test";
import { lightboxStatusFor, lightboxStatusForSurfaces } from "../workspace-image-lightbox-status";

describe("lightboxStatusFor", () => {
  test("maps every publication phase", () => {
    expect(lightboxStatusFor("loading")).toBe("loading");
    expect(lightboxStatusFor("loaded")).toBe("ready");
    expect(lightboxStatusFor("exhausted")).toBe("failed");
  });
});

describe("lightboxStatusForSurfaces", () => {
  test("is ready as soon as any surface decoded the bytes", () => {
    expect(lightboxStatusForSurfaces(["exhausted", "loaded", undefined])).toBe("ready");
  });

  test("keeps loading until every known surface gave up", () => {
    expect(lightboxStatusForSurfaces(["loading", "exhausted", undefined])).toBe("loading");
    expect(lightboxStatusForSurfaces(["exhausted", undefined])).toBe("loading");
    expect(lightboxStatusForSurfaces(["exhausted", "exhausted"])).toBe("failed");
  });

  test("keeps loading while no surface has settled", () => {
    expect(lightboxStatusForSurfaces([undefined, "loading", undefined])).toBe("loading");
    expect(lightboxStatusForSurfaces([])).toBe("loading");
  });
});
