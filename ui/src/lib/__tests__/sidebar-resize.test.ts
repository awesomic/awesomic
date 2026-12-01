import { describe, expect, test } from "bun:test";
import {
  clampSidebarWidth,
  DEFAULT_SIDEBAR_WIDTH_PX,
  MAX_SIDEBAR_WIDTH_PX,
  MIN_SIDEBAR_WIDTH_PX,
  parseStoredSidebarWidth,
} from "../sidebar-resize";

describe("sidebar resize", () => {
  test("uses the default for missing and malformed persisted widths", () => {
    expect(parseStoredSidebarWidth(null, 1_440)).toBe(DEFAULT_SIDEBAR_WIDTH_PX);
    expect(parseStoredSidebarWidth("", 1_440)).toBe(DEFAULT_SIDEBAR_WIDTH_PX);
    expect(parseStoredSidebarWidth("   ", 1_440)).toBe(DEFAULT_SIDEBAR_WIDTH_PX);
    expect(parseStoredSidebarWidth("not-a-number", 1_440)).toBe(DEFAULT_SIDEBAR_WIDTH_PX);
    expect(parseStoredSidebarWidth("Infinity", 1_440)).toBe(DEFAULT_SIDEBAR_WIDTH_PX);
  });

  test("clamps persisted widths to the desktop bounds", () => {
    expect(parseStoredSidebarWidth("180", 1_440)).toBe(MIN_SIDEBAR_WIDTH_PX);
    expect(parseStoredSidebarWidth("320", 1_440)).toBe(320);
    expect(parseStoredSidebarWidth("900", 1_440)).toBe(MAX_SIDEBAR_WIDTH_PX);
  });

  test("keeps useful workspace width when the viewport narrows", () => {
    expect(clampSidebarWidth(480, 640)).toBe(416);
    expect(clampSidebarWidth(480, 560)).toBe(336);
    expect(clampSidebarWidth(300, Number.POSITIVE_INFINITY)).toBe(300);
  });

  test("minimum width clears the widest wordmark so it never overlaps the collapse toggle", () => {
    const headerLeftOffsetPx = 20;
    const widestWordmarkPx = Math.ceil((16 * 865) / 76);
    const toggleZonePx = 53;
    expect(MIN_SIDEBAR_WIDTH_PX).toBe(headerLeftOffsetPx + widestWordmarkPx + toggleZonePx);
    // widest wordmark's right edge + the toggle zone must fit inside the minimum width
    expect(MIN_SIDEBAR_WIDTH_PX).toBeGreaterThanOrEqual(headerLeftOffsetPx + widestWordmarkPx + toggleZonePx);
  });
});
