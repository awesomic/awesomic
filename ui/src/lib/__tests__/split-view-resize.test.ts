import { describe, expect, it } from "bun:test";
import {
  clampPanelFraction,
  pinnedDefaultFraction,
  shouldPushPanelAsPage,
  shouldUseExclusivePanel,
  splitMinLeftPx,
} from "../split-view-resize";

describe("clampPanelFraction", () => {
  it("keeps a fraction that satisfies both minimums", () => {
    expect(clampPanelFraction(1000, 0.55, 360, 400)).toBeCloseTo(0.55);
  });

  it("clamps a too-wide panel so the chat keeps its minimum", () => {
    // desired 900px panel → max 640px (1000 - 360 chat min)
    expect(clampPanelFraction(1000, 0.9, 360, 400)).toBeCloseTo(0.64);
  });

  it("clamps a too-narrow panel up to its minimum", () => {
    // desired 100px panel → min 400px
    expect(clampPanelFraction(1000, 0.1, 360, 400)).toBeCloseTo(0.4);
  });

  it("returns the desired fraction unchanged when the container is not measured yet", () => {
    expect(clampPanelFraction(0, 0.55, 360, 400)).toBe(0.55);
    expect(clampPanelFraction(Number.NaN, 0.42, 360, 400)).toBe(0.42);
  });

  it("keeps the panel on-screen when the container is too small for both minimums", () => {
    const f = clampPanelFraction(500, 0.55, 360, 400);
    expect(f).toBeGreaterThan(0);
    expect(f).toBeLessThanOrEqual(1);
  });
});

describe("shouldUseExclusivePanel", () => {
  it("uses the exclusive panel only after the container has been measured below its threshold", () => {
    expect(shouldUseExclusivePanel(0, 760)).toBe(false);
    expect(shouldUseExclusivePanel(759, 760)).toBe(true);
    expect(shouldUseExclusivePanel(760, 760)).toBe(false);
    expect(shouldUseExclusivePanel(1200, 760)).toBe(false);
  });

  it("an upright iPad opens the panel over the chat at any width, before it is measured too", () => {
    expect(shouldUseExclusivePanel(0, 760, true)).toBe(true);
    expect(shouldUseExclusivePanel(981, 760, true)).toBe(true);
  });
});

describe("shouldPushPanelAsPage", () => {
  it("a phone's exclusive panel with a back handler becomes a pushed page", () => {
    expect(
      shouldPushPanelAsPage({ exclusivePanel: true, hasBackHandler: true, mobileViewport: true, tabletCompact: false }),
    ).toBe(true);
  });

  it("a squeezed desktop window keeps its modal treatment", () => {
    expect(
      shouldPushPanelAsPage({
        exclusivePanel: true,
        hasBackHandler: true,
        mobileViewport: false,
        tabletCompact: false,
      }),
    ).toBe(false);
  });

  it("an upright iPad's exclusive panel slides in as a pushed page too", () => {
    expect(
      shouldPushPanelAsPage({ exclusivePanel: true, hasBackHandler: true, mobileViewport: false, tabletCompact: true }),
    ).toBe(true);
  });

  it("no back handler means no pushed page", () => {
    expect(
      shouldPushPanelAsPage({
        exclusivePanel: true,
        hasBackHandler: false,
        mobileViewport: true,
        tabletCompact: false,
      }),
    ).toBe(false);
  });
});

describe("pinnedDefaultFraction", () => {
  it("gives the panel what is left after a pinned chat width", () => {
    expect(pinnedDefaultFraction(1400, { leftPx: 440 })).toBeCloseTo(960 / 1400);
  });

  it("gives the panel exactly a pinned panel width", () => {
    expect(pinnedDefaultFraction(1400, { rightPx: 400 })).toBeCloseTo(400 / 1400);
  });

  it("lets a pinned chat width win over a pinned panel width", () => {
    expect(pinnedDefaultFraction(1400, { leftPx: 440, rightPx: 400 })).toBeCloseTo(960 / 1400);
  });

  it("has no pinned fraction without a pinned width", () => {
    expect(pinnedDefaultFraction(1400, {})).toBeNull();
  });

  it("has no pinned fraction until the container is measured", () => {
    expect(pinnedDefaultFraction(0, { rightPx: 400 })).toBeNull();
    expect(pinnedDefaultFraction(Number.NaN, { leftPx: 440 })).toBeNull();
  });
});

describe("splitMinLeftPx", () => {
  it("a touch tablet keeps the chat at least a readable column wide", () => {
    expect(splitMinLeftPx({ minLeftPx: 360, finePointer: false, phone: false })).toBe(420);
    expect(splitMinLeftPx({ minLeftPx: 480, finePointer: false, phone: false })).toBe(480);
  });

  it("a mouse and a phone held sideways keep the caller's minimum", () => {
    expect(splitMinLeftPx({ minLeftPx: 360, finePointer: true, phone: false })).toBe(360);
    expect(splitMinLeftPx({ minLeftPx: 360, finePointer: false, phone: true })).toBe(360);
  });
});
