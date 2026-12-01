import { describe, expect, test } from "bun:test";
import {
  isCommitDistance,
  isHorizontalGesture,
  resolveSwipeOffset,
  resolveSwipeRelease,
  SWIPE_BACK_EDGE_PX,
  startsInBackEdge,
  swipeSideOf,
} from "../mobile-row-swipe";

const REST = 160;
const ROW = 390;

describe("row swipe gesture maths", () => {
  test("a mostly-vertical drag never owns the gesture", () => {
    expect(isHorizontalGesture(30, 10)).toBe(true);
    expect(isHorizontalGesture(10, 30)).toBe(false);
    expect(isHorizontalGesture(12, 10)).toBe(false);
  });

  test("direction picks the side the actions live on", () => {
    expect(swipeSideOf(-40)).toBe("trailing");
    expect(swipeSideOf(40)).toBe("leading");
  });

  test("travel is free up to the pane width, then damped", () => {
    expect(resolveSwipeOffset(-120, REST)).toBe(-120);
    expect(resolveSwipeOffset(-160, REST)).toBe(-160);
    expect(resolveSwipeOffset(-260, REST)).toBe(-215);
    expect(resolveSwipeOffset(260, REST)).toBe(215);
  });

  test("commit needs nearly half the row", () => {
    expect(isCommitDistance(-170, ROW, REST)).toBe(false);
    expect(isCommitDistance(-176, ROW, REST)).toBe(true);
    expect(isCommitDistance(200, ROW, REST)).toBe(true);
    expect(isCommitDistance(-200, 0, REST)).toBe(false);
  });

  test("a fully revealed trailing pane stays safe on the narrowest phone", () => {
    const rowWidth = 296;
    const restWidth = 148;

    expect(isCommitDistance(-restWidth, rowWidth, restWidth)).toBe(false);
    expect(isCommitDistance(-157, rowWidth, restWidth)).toBe(false);
    expect(isCommitDistance(-158, rowWidth, restWidth)).toBe(true);
    expect(resolveSwipeRelease(-restWidth, 0, restWidth, rowWidth)).toEqual({
      kind: "rest",
      side: "trailing",
    });
    expect(resolveSwipeRelease(-157, 0, restWidth, rowWidth)).toEqual({ kind: "rest", side: "trailing" });
    expect(resolveSwipeRelease(-158, 0, restWidth, rowWidth)).toEqual({ kind: "commit", side: "trailing" });
  });

  test("wider rows keep the proportional commit boundary", () => {
    const rowWidth = 351;
    const restWidth = 148;

    expect(isCommitDistance(-157, rowWidth, restWidth)).toBe(false);
    expect(isCommitDistance(-158, rowWidth, restWidth)).toBe(true);
    expect(isCommitDistance(133, 296, 76)).toBe(false);
    expect(isCommitDistance(134, 296, 76)).toBe(true);
  });

  test("a short drag springs back", () => {
    expect(resolveSwipeRelease(-6, 0, REST, ROW)).toEqual({ kind: "closed" });
    expect(resolveSwipeRelease(-40, 0, REST, ROW)).toEqual({ kind: "closed" });
  });

  test("passing half the pane rests it open", () => {
    expect(resolveSwipeRelease(-90, 0, REST, ROW)).toEqual({ kind: "rest", side: "trailing" });
    expect(resolveSwipeRelease(90, 0, REST, ROW)).toEqual({ kind: "rest", side: "leading" });
  });

  test("a flick opens from a short drag and closes from a long one", () => {
    expect(resolveSwipeRelease(-30, -0.8, REST, ROW)).toEqual({ kind: "rest", side: "trailing" });
    expect(resolveSwipeRelease(-140, 0.8, REST, ROW)).toEqual({ kind: "closed" });
  });

  test("a long drag runs the primary action", () => {
    expect(resolveSwipeRelease(-260, 0, REST, ROW)).toEqual({ kind: "commit", side: "trailing" });
    expect(resolveSwipeRelease(260, 0, REST, ROW)).toEqual({ kind: "commit", side: "leading" });
  });
});

describe("back-gesture edge", () => {
  test("a touch inside the left strip belongs to the back gesture", () => {
    expect(startsInBackEdge(0)).toBe(true);
    expect(startsInBackEdge(SWIPE_BACK_EDGE_PX)).toBe(true);
    expect(startsInBackEdge(SWIPE_BACK_EDGE_PX + 1)).toBe(false);
    expect(startsInBackEdge(195)).toBe(false);
  });
});
