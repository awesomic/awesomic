import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import {
  isHorizontalGesture,
  resolveDragOffset,
  resolveSwipeRelease,
  SWIPE_CLOSE_EXEMPT_ATTR,
  startsInSwipeExemptRegion,
} from "../use-swipe-to-close";

const WIDTH = 400; // 30% threshold = 120px

describe("resolveSwipeRelease (left-anchored panel)", () => {
  test("dismisses when dragged just past 30% of the panel width", () => {
    expect(resolveSwipeRelease(-121, 0, WIDTH, "left")).toBe("dismiss");
  });

  test("springs back when released just short of the distance threshold", () => {
    expect(resolveSwipeRelease(-120, 0, WIDTH, "left")).toBe("spring");
    expect(resolveSwipeRelease(-80, -0.1, WIDTH, "left")).toBe("spring");
  });

  test("dismisses on a fast flick even below the distance threshold", () => {
    expect(resolveSwipeRelease(-20, -0.5, WIDTH, "left")).toBe("dismiss");
  });

  test("springs back on a slow drift whose speed is under the flick cutoff", () => {
    expect(resolveSwipeRelease(-10, -0.39, WIDTH, "left")).toBe("spring");
  });
});

describe("resolveSwipeRelease (right-anchored panel)", () => {
  test("dismisses past the distance threshold and on a rightward flick", () => {
    expect(resolveSwipeRelease(121, 0, WIDTH, "right")).toBe("dismiss");
    expect(resolveSwipeRelease(20, 0.5, WIDTH, "right")).toBe("dismiss");
  });

  test("springs back on a wrong-direction (leftward) drag no matter how far", () => {
    expect(resolveSwipeRelease(-300, -1, WIDTH, "right")).toBe("spring");
  });
});

describe("resolveSwipeRelease (bottom sheet dragged down)", () => {
  const HEIGHT = 700; // 30% threshold = 210px

  test("dismisses when dragged just past 30% of the sheet height", () => {
    expect(resolveSwipeRelease(211, 0, HEIGHT, "down")).toBe("dismiss");
  });

  test("springs back just short of the distance threshold", () => {
    expect(resolveSwipeRelease(210, 0, HEIGHT, "down")).toBe("spring");
  });

  test("dismisses on a fast downward flick from near the top", () => {
    expect(resolveSwipeRelease(24, 0.5, HEIGHT, "down")).toBe("dismiss");
  });

  test("springs back when the finger travels up, however far", () => {
    expect(resolveSwipeRelease(-400, -1, HEIGHT, "down")).toBe("spring");
  });

  test("clamps upward travel so the sheet never lifts past its anchor", () => {
    expect(resolveDragOffset(-120, "down")).toBe(0);
    expect(resolveDragOffset(120, "down")).toBe(120);
  });
});

describe("isHorizontalGesture", () => {
  test("owns the gesture only when horizontal travel beats vertical by 1.2x", () => {
    expect(isHorizontalGesture(30, 20)).toBe(true); // 30 > 24
    expect(isHorizontalGesture(20, 20)).toBe(false); // 20 !> 24 → scroll wins
    expect(isHorizontalGesture(10, 40)).toBe(false);
  });
});

describe("resolveDragOffset", () => {
  test("a left panel only follows leftward travel and never crosses its origin", () => {
    expect(resolveDragOffset(-50, "left")).toBe(-50);
    expect(resolveDragOffset(50, "left")).toBe(0);
  });

  test("a right panel only follows rightward travel and never crosses its origin", () => {
    expect(resolveDragOffset(50, "right")).toBe(50);
    expect(resolveDragOffset(-50, "right")).toBe(0);
  });
});

describe("startsInSwipeExemptRegion", () => {
  const { document } = parseHTML(
    `<div data-slot="panel"><ul ${SWIPE_CLOSE_EXEMPT_ATTR}><li><button id="tab">tab</button></li></ul><p id="body">list</p></div>`,
  );

  test("a gesture that starts inside a region that scrolls sideways itself is left to that region", () => {
    expect(startsInSwipeExemptRegion(document.getElementById("tab") as unknown as Element)).toBe(true);
  });

  test("a gesture anywhere else in the panel still drags it", () => {
    expect(startsInSwipeExemptRegion(document.getElementById("body") as unknown as Element)).toBe(false);
    expect(startsInSwipeExemptRegion(null)).toBe(false);
  });
});
