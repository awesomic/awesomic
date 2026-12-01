import { describe, expect, it } from "bun:test";
import {
  anchoredPinPx,
  clickToContentPercent,
  contentPercentToPx,
  isPinWithinViewport,
  isPreviewAnchorsMessage,
  isPreviewHitMessage,
  isPreviewScrolledMessage,
  PREVIEW_ANCHORS_MESSAGE,
  PREVIEW_HIT_MESSAGE,
  PREVIEW_SCROLLED_MESSAGE,
  type PreviewAnchorRect,
  screenToContentPercent,
} from "../preview-comment-anchor";

function scrollMsg(overrides: Record<string, unknown> = {}) {
  return {
    type: PREVIEW_SCROLLED_MESSAGE,
    scrollTop: 0,
    scrollLeft: 0,
    scrollWidth: 1000,
    scrollHeight: 4000,
    clientWidth: 1000,
    clientHeight: 800,
    ...overrides,
  };
}

describe("isPreviewScrolledMessage", () => {
  it("accepts a fully-formed scroll report", () => {
    expect(isPreviewScrolledMessage(scrollMsg())).toBe(true);
  });

  it("rejects wrong type, missing fields, and non-numbers", () => {
    expect(isPreviewScrolledMessage(null)).toBe(false);
    expect(isPreviewScrolledMessage({ type: "somic:preview-scroll", deltaY: 10 })).toBe(false);
    const { scrollHeight: _omit, ...missing } = scrollMsg();
    expect(isPreviewScrolledMessage(missing)).toBe(false);
    expect(isPreviewScrolledMessage(scrollMsg({ scrollTop: "0" }))).toBe(false);
    expect(isPreviewScrolledMessage(scrollMsg({ scrollHeight: Number.NaN }))).toBe(false);
  });
});

describe("clickToContentPercent", () => {
  it("at scroll 0 a click maps to its fraction of the content extent", () => {
    // click 400px down a 4000px document → 10%
    expect(clickToContentPercent(400, 0, 4000)).toBeCloseTo(10);
  });

  it("adds the current scroll offset so the same screen point lands deeper in the document", () => {
    // 400px down the viewport while scrolled 2000px → 2400/4000 = 60%
    expect(clickToContentPercent(400, 2000, 4000)).toBeCloseTo(60);
  });

  it("degrades to a viewport percentage when there is no scroll extent (fixed artboard)", () => {
    // scrollSize == clientHeight → identical to the old % behavior
    expect(clickToContentPercent(240, 0, 800)).toBeCloseTo(30);
  });

  it("returns 0 for a zero / invalid content extent instead of NaN/Infinity", () => {
    expect(clickToContentPercent(400, 0, 0)).toBe(0);
    expect(clickToContentPercent(400, 0, -10)).toBe(0);
  });
});

describe("screenToContentPercent", () => {
  it("at zoom 1 behaves like a plain content-space click", () => {
    // click at screen x=400, overlay origin 0, no scroll, 4000px content → 10%
    expect(screenToContentPercent(400, 0, 1, 0, 4000)).toBeCloseTo(10);
  });

  it("divides the screen click by the scale so split-pane (zoom<1) pins land right", () => {
    // The overlay is inside a CSS `zoom: 0.5` wrapper: a 200px screen offset is
    // 400px of iframe content → 10% of a 4000px document (not 5%).
    expect(screenToContentPercent(200, 0, 0.5, 0, 4000)).toBeCloseTo(10);
    // Without the scale division this would wrongly read 5% — the split bug.
    expect(screenToContentPercent(200, 0, 0.5, 0, 4000)).not.toBeCloseTo(5);
  });

  it("subtracts the overlay origin and adds the scroll offset", () => {
    // screen 700, origin 100 → 600 screen → /0.5 = 1200 content; +800 scroll = 2000/4000 = 50%
    expect(screenToContentPercent(700, 100, 0.5, 800, 4000)).toBeCloseTo(50);
  });

  it("treats a zero/undefined zoom as 1 instead of dividing by zero", () => {
    expect(screenToContentPercent(400, 0, 0, 0, 4000)).toBeCloseTo(10);
  });
});

describe("contentPercentToPx", () => {
  it("is the inverse of clickToContentPercent at the capture scroll position", () => {
    const pct = clickToContentPercent(400, 2000, 4000); // 60%
    // viewed at the same scroll → back to the original 400px viewport offset
    expect(contentPercentToPx(pct, 4000, 2000)).toBeCloseTo(400);
  });

  it("translates by scroll: scrolling down moves the pin up", () => {
    const pct = 60; // 2400px into a 4000px doc
    expect(contentPercentToPx(pct, 4000, 0)).toBeCloseTo(2400);
    expect(contentPercentToPx(pct, 4000, 2400)).toBeCloseTo(0);
    expect(contentPercentToPx(pct, 4000, 3000)).toBeCloseTo(-600);
  });
});

describe("isPinWithinViewport", () => {
  it("shows pins inside the visible band and the edge margin", () => {
    expect(isPinWithinViewport(500, 400, 1000, 800)).toBe(true);
    expect(isPinWithinViewport(-10, 400, 1000, 800)).toBe(true); // within default margin
    expect(isPinWithinViewport(500, 815, 1000, 800)).toBe(true);
  });

  it("hides pins scrolled well out of view", () => {
    expect(isPinWithinViewport(500, -600, 1000, 800)).toBe(false);
    expect(isPinWithinViewport(500, 1200, 1000, 800)).toBe(false);
  });
});

describe("isPreviewHitMessage", () => {
  it("accepts a well-formed hit reply", () => {
    expect(
      isPreviewHitMessage({
        type: PREVIEW_HIT_MESSAGE,
        requestId: "r1",
        selector: "div:nth-of-type(1)",
        offsetX: 0.5,
        offsetY: 0.2,
      }),
    ).toBe(true);
  });
  it("rejects an empty selector or wrong type or non-finite offsets", () => {
    expect(
      isPreviewHitMessage({ type: PREVIEW_HIT_MESSAGE, requestId: "r", selector: "", offsetX: 0, offsetY: 0 }),
    ).toBe(false);
    expect(isPreviewHitMessage({ type: "other", requestId: "r", selector: "a", offsetX: 0, offsetY: 0 })).toBe(false);
    expect(
      isPreviewHitMessage({
        type: PREVIEW_HIT_MESSAGE,
        requestId: "r",
        selector: "a",
        offsetX: Number.NaN,
        offsetY: 0,
      }),
    ).toBe(false);
  });
});

describe("isPreviewAnchorsMessage", () => {
  it("accepts an anchors report and rejects malformed ones", () => {
    expect(
      isPreviewAnchorsMessage({
        type: PREVIEW_ANCHORS_MESSAGE,
        anchors: [{ id: "c1", found: true, left: 1, top: 2, width: 3, height: 4 }],
      }),
    ).toBe(true);
    expect(isPreviewAnchorsMessage({ type: PREVIEW_ANCHORS_MESSAGE, anchors: "nope" })).toBe(false);
    expect(isPreviewAnchorsMessage({ type: PREVIEW_ANCHORS_MESSAGE, anchors: [{ id: 1, found: true }] })).toBe(false);
  });
});

describe("anchoredPinPx", () => {
  const rect: PreviewAnchorRect = { id: "c1", found: true, left: 100, top: 200, width: 80, height: 40 };

  it("places the pin at the element rect + intra-element offset, minus scroll", () => {
    // offset 50%/25% within the rect → (100+40, 200+10) doc, minus scroll (10, 30)
    expect(anchoredPinPx(rect, 50, 25, 10, 30)).toEqual({ left: 130, top: 180 });
  });

  it("returns null when the rect is missing or not found (fallback to coord-%)", () => {
    expect(anchoredPinPx(undefined, 50, 25, 0, 0)).toBeNull();
    expect(anchoredPinPx({ ...rect, found: false }, 50, 25, 0, 0)).toBeNull();
  });
});
