import { describe, expect, test } from "bun:test";
import { computeSingleArtboardStartTransform, computeSlideFit } from "../single-artboard-fit";

describe("computeSingleArtboardStartTransform", () => {
  test("fits a desktop artboard to the visible project preview width", () => {
    const result = computeSingleArtboardStartTransform({
      containerWidth: 1056,
      containerHeight: 760,
      artboardWidth: 1440,
      artboardHeight: 4000,
      paddingX: 144,
      topOffset: 125,
      minZoom: 0.1,
    });

    expect(result?.zoom).toBeCloseTo(0.533333, 5);
    expect(result?.x).toBeCloseTo(246.4, 5);
  });

  test("keeps the artboard top edge at the requested opening offset after height changes", () => {
    const input = {
      containerWidth: 1056,
      containerHeight: 760,
      artboardWidth: 1440,
      paddingX: 144,
      topOffset: 125,
      minZoom: 0.1,
    };
    const first = computeSingleArtboardStartTransform({ ...input, artboardHeight: 4000 });
    const measured = computeSingleArtboardStartTransform({ ...input, artboardHeight: 6200 });

    expect(first).not.toBeNull();
    expect(measured).not.toBeNull();
    if (!measured) throw new Error("expected measured transform");
    const localTop = input.containerHeight / 2 - 6200 / 2;
    expect(measured.y + localTop * measured.zoom).toBeCloseTo(input.topOffset, 5);
  });

  test("does not zoom in when the artboard already fits", () => {
    const result = computeSingleArtboardStartTransform({
      containerWidth: 1800,
      containerHeight: 900,
      artboardWidth: 1440,
      artboardHeight: 2200,
      paddingX: 144,
      topOffset: 125,
      minZoom: 0.1,
    });

    expect(result?.zoom).toBe(1);
  });

  test("returns null for invalid dimensions", () => {
    expect(
      computeSingleArtboardStartTransform({
        containerWidth: 0,
        containerHeight: 760,
        artboardWidth: 1440,
        artboardHeight: 4000,
        paddingX: 144,
        topOffset: 125,
        minZoom: 0.1,
      }),
    ).toBeNull();
  });
});

describe("computeSlideFit", () => {
  const ARTBOARD = { w: 1280, h: 720 };

  test("narrow/tall panel: fits by width, letterboxes top and bottom", () => {
    const fit = computeSlideFit(800, 900, ARTBOARD.w, ARTBOARD.h);
    expect(fit).not.toBeNull();
    if (!fit) throw new Error("expected fit");
    // Width is the binding constraint (800/1280 < 900/720).
    expect(fit.zoom).toBeCloseTo(800 / 1280, 6);
    // Slide height after scaling leaves vertical letterbox bands.
    expect(ARTBOARD.h * fit.zoom).toBeLessThan(900);
    expect(fit.offsetY).toBeGreaterThan(0);
    expect(fit.offsetX).toBeCloseTo(0, 6);
  });

  test("wide/short panel: fits by height, pillarboxes left and right", () => {
    const fit = computeSlideFit(2000, 500, ARTBOARD.w, ARTBOARD.h);
    expect(fit).not.toBeNull();
    if (!fit) throw new Error("expected fit");
    // Height is the binding constraint (500/720 < 2000/1280).
    expect(fit.zoom).toBeCloseTo(500 / 720, 6);
    expect(ARTBOARD.w * fit.zoom).toBeLessThan(2000);
    expect(fit.offsetX).toBeGreaterThan(0);
    expect(fit.offsetY).toBeCloseTo(0, 6);
  });

  test("panel larger than artboard: upscales past 1 (no cap)", () => {
    const fit = computeSlideFit(2560, 1440, ARTBOARD.w, ARTBOARD.h);
    expect(fit).not.toBeNull();
    if (!fit) throw new Error("expected fit");
    expect(fit.zoom).toBeGreaterThan(1);
    expect(fit.zoom).toBeCloseTo(2, 6);
  });

  test("scales uniformly — never distorts the slide aspect", () => {
    const fit = computeSlideFit(1111, 777, ARTBOARD.w, ARTBOARD.h);
    if (!fit) throw new Error("expected fit");
    const scaledAspect = (ARTBOARD.w * fit.zoom) / (ARTBOARD.h * fit.zoom);
    expect(scaledAspect).toBeCloseTo(ARTBOARD.w / ARTBOARD.h, 6);
  });

  // Phone widths were never covered: every panel in this suite was 800px or
  // wider, which is how a deck could render 1280x2770 on a 390px screen without
  // a single test going red.
  test("phone portrait 390x844: fits by width and keeps a true 16:9 slide", () => {
    const fit = computeSlideFit(390, 844, ARTBOARD.w, ARTBOARD.h);
    if (!fit) throw new Error("expected fit");
    expect(fit.zoom).toBeCloseTo(390 / 1280, 6);
    const width = ARTBOARD.w * fit.zoom;
    const height = ARTBOARD.h * fit.zoom;
    expect(width).toBeCloseTo(390, 4);
    expect(height).toBeCloseTo(219.375, 4);
    expect(width / height).toBeCloseTo(16 / 9, 6);
    // Letterbox above and below, never a portrait slide.
    expect(fit.offsetY).toBeGreaterThan(0);
    expect(fit.offsetX).toBeCloseTo(0, 6);
  });

  test("phone portrait 375 and 430 stay 16:9 with the height as slack", () => {
    for (const [panelWidth, panelHeight] of [
      [375, 812],
      [430, 932],
    ] as const) {
      const fit = computeSlideFit(panelWidth, panelHeight, ARTBOARD.w, ARTBOARD.h);
      if (!fit) throw new Error("expected fit");
      expect(fit.zoom).toBeCloseTo(panelWidth / ARTBOARD.w, 6);
      expect((ARTBOARD.w * fit.zoom) / (ARTBOARD.h * fit.zoom)).toBeCloseTo(16 / 9, 6);
      expect(ARTBOARD.h * fit.zoom).toBeLessThan(panelHeight);
    }
  });

  test("phone landscape 844x390: height binds, and the slide is 1.75x the portrait scale", () => {
    const portrait = computeSlideFit(390, 844, ARTBOARD.w, ARTBOARD.h);
    const landscape = computeSlideFit(844, 390, ARTBOARD.w, ARTBOARD.h);
    if (!portrait || !landscape) throw new Error("expected fit");
    expect(landscape.zoom).toBeCloseTo(390 / 720, 6);
    expect(landscape.offsetX).toBeGreaterThan(0);
    // The readability argument for offering landscape at all.
    expect(landscape.zoom / portrait.zoom).toBeCloseTo(1.7778, 3);
  });

  test("centers the slide in the panel", () => {
    const fit = computeSlideFit(1600, 900, ARTBOARD.w, ARTBOARD.h);
    if (!fit) throw new Error("expected fit");
    expect(fit.offsetX * 2 + ARTBOARD.w * fit.zoom).toBeCloseTo(1600, 4);
    expect(fit.offsetY * 2 + ARTBOARD.h * fit.zoom).toBeCloseTo(900, 4);
  });

  test("returns null for non-positive or non-finite inputs", () => {
    expect(computeSlideFit(0, 900, ARTBOARD.w, ARTBOARD.h)).toBeNull();
    expect(computeSlideFit(800, 0, ARTBOARD.w, ARTBOARD.h)).toBeNull();
    expect(computeSlideFit(800, 900, 0, ARTBOARD.h)).toBeNull();
    expect(computeSlideFit(Number.NaN, 900, ARTBOARD.w, ARTBOARD.h)).toBeNull();
  });
});
