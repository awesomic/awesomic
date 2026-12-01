import { expect, test } from "bun:test";
import { keyboardEdgeGlideOffset } from "../use-keyboard-edge-glide";

test("the keyboard taking the tab bar's room starts the composer above its new place", () => {
  // 72px reserve → 0: the composer drops 72px, so it starts 72px up and slides down.
  expect(keyboardEdgeGlideOffset(72, 0)).toBe(-72);
});

test("the keyboard leaving starts the composer below its new place", () => {
  expect(keyboardEdgeGlideOffset(0, 72)).toBe(72);
});

test("a sub-pixel or unreadable change does not animate", () => {
  expect(keyboardEdgeGlideOffset(72, 71)).toBeNull();
  expect(keyboardEdgeGlideOffset(Number.NaN, 0)).toBeNull();
  expect(keyboardEdgeGlideOffset(0, Number.POSITIVE_INFINITY)).toBeNull();
});
