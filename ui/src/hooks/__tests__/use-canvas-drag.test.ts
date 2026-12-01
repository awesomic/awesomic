/**
 * Pure-logic tests for the drag hook (T2.5). Hook itself drives window
 * pointer events — exercised manually + via Playwright. Manhattan
 * threshold is the one piece small enough to verify in isolation.
 */

import { describe, expect, test } from "bun:test";
import { DEFAULT_CLICK_THRESHOLD, isDragMovement, matchesDragClickSuppression } from "../use-canvas-drag.ts";

describe("isDragMovement", () => {
  test("under threshold counts as a click", () => {
    expect(isDragMovement(0, 0)).toBe(false);
    expect(isDragMovement(2, 1)).toBe(false);
    expect(isDragMovement(-1, -2)).toBe(false);
  });

  test("at or above threshold counts as a drag", () => {
    expect(isDragMovement(DEFAULT_CLICK_THRESHOLD, 0)).toBe(true);
    expect(isDragMovement(0, DEFAULT_CLICK_THRESHOLD)).toBe(true);
    expect(isDragMovement(2, 2)).toBe(true);
    expect(isDragMovement(-3, -3)).toBe(true);
  });

  test("custom threshold overrides the default", () => {
    expect(isDragMovement(5, 5, 100)).toBe(false);
    expect(isDragMovement(60, 60, 100)).toBe(true);
  });
});

describe("matchesDragClickSuppression", () => {
  test("matches only the item that completed a drag", () => {
    const suppression = { itemKind: "file" as const, itemId: "file-1" };

    expect(matchesDragClickSuppression(suppression, "file", "file-1")).toBe(true);
    expect(matchesDragClickSuppression(suppression, "file", "file-2")).toBe(false);
    expect(matchesDragClickSuppression(suppression, "folder", "file-1")).toBe(false);
  });

  test("does not suppress clicks when no drag was completed", () => {
    expect(matchesDragClickSuppression(null, "file", "file-1")).toBe(false);
  });
});
