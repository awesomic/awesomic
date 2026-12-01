import { expect, test } from "bun:test";
import {
  fitRowScale,
  MIN_FIT_ROW_SCALE,
  MIN_TOUCH_TARGET_PX,
  NEW_CHAT_ROW_MIN_SCALE,
  ROW_TOUCH_ROOM_ABOVE_PX,
  ROW_TOUCH_ROOM_PX,
  rowTouchSpans,
  type TouchSpan,
} from "@/components/prompt/composer-mobile/use-fit-row-scale";

test("keeps the designed size when the row fits", () => {
  expect(fitRowScale(347, 325)).toBe(1);
  expect(fitRowScale(325, 325)).toBe(1);
});

test("shrinks a row that is too wide, rounding down so it never overflows", () => {
  // 360 px phone, agent idle: 314 px of room for a 325 px row.
  expect(fitRowScale(314, 325)).toBe(0.96);
  // 320 px phone, agent running: 274 px of room for a 369 px row.
  expect(fitRowScale(274, 369)).toBe(0.74);
});

test("whole-pixel rooms never yield a scale whose row overflows", () => {
  for (let natural = 300; natural <= 400; natural += 1) {
    for (let available = 200; available < natural; available += 1) {
      const scale = fitRowScale(available, natural);
      if (scale > MIN_FIT_ROW_SCALE) expect(scale * natural).toBeLessThanOrEqual(available + 1e-6);
    }
  }
});

test("an exact fit is not floored a step low by float error", () => {
  expect(fitRowScale(0.94 * 369, 369)).toBe(0.94);
});

test("never shrinks below the readable floor", () => {
  expect(fitRowScale(150, 369)).toBe(MIN_FIT_ROW_SCALE);
});

test("the new-chat row may shrink below the default floor to stay on one line at 320px", () => {
  // 320 px phone: 274 px of room for the 417 px new-chat row (plus, Agent chip, capsule, mic, send).
  expect(fitRowScale(274, 417)).toBe(MIN_FIT_ROW_SCALE);
  expect(fitRowScale(274, 417, NEW_CHAT_ROW_MIN_SCALE)).toBe(0.65);
  expect(fitRowScale(150, 417, NEW_CHAT_ROW_MIN_SCALE)).toBe(NEW_CHAT_ROW_MIN_SCALE);
});

test("an unmeasured row stays at full size", () => {
  expect(fitRowScale(0, 325)).toBe(1);
  expect(fitRowScale(314, 0)).toBe(1);
});

/**
 * The new-chat row as a browser lays it out on screen (px), left to right: plus, Agent chip, settings
 * capsule, mic, Send. The row starts 22px in (composer edge + padding), `room` px wide, scaled by `scale`.
 */
function newChatRow(room: number, scale: number): { controls: TouchSpan[]; bounds: TouchSpan } {
  const start = 22;
  const widths = [44, 112, 152];
  const controls: TouchSpan[] = [];
  let x = start;
  for (const width of widths) {
    controls.push({ start: x, end: x + width * scale });
    x += (width + 6) * scale;
  }
  // Mic and Send sit at the row's far end (`ml-auto`), 4px apart before scaling.
  const end = start + room;
  controls.push({ start: end - (44 * 2 + 4) * scale, end: end - (44 + 4) * scale });
  controls.push({ start: end - 44 * scale, end });
  return { controls, bounds: { start: start - ROW_TOUCH_ROOM_PX, end: end + ROW_TOUCH_ROOM_PX } };
}

const length = (span: TouchSpan) => span.end - span.start;

function expectNoOverlap(spans: readonly TouchSpan[]): void {
  for (let i = 1; i < spans.length; i += 1) {
    expect(spans[i]?.start).toBeGreaterThanOrEqual((spans[i - 1] as TouchSpan).end - 1e-9);
  }
}

test("a 390px phone's shrunken row keeps every control 44px wide to tap", () => {
  const { controls, bounds } = newChatRow(346, 0.82);
  const spans = rowTouchSpans(controls, bounds);
  for (const [i, span] of spans.entries()) {
    expect(length(span)).toBeGreaterThanOrEqual(Math.min(MIN_TOUCH_TARGET_PX, 43.5));
    expect(span.start).toBeLessThanOrEqual((controls[i] as TouchSpan).start);
    expect(span.end).toBeGreaterThanOrEqual((controls[i] as TouchSpan).end);
  }
  expectNoOverlap(spans);
});

test("at the 0.6 floor no control's target covers a neighbour, and each takes the room beside it", () => {
  // The widest row at the floor: 418px laid out, 251px on screen, no slack between the groups.
  const { controls, bounds } = newChatRow(251, 0.6);
  const spans = rowTouchSpans(controls, bounds);
  expectNoOverlap(spans);
  const [add, chip, capsule, mic, send] = spans as [TouchSpan, TouchSpan, TouchSpan, TouchSpan, TouchSpan];
  // Plus reaches into the composer's padding and takes the whole gap before the wide chip.
  expect(add).toEqual({ start: bounds.start, end: (controls[1] as TouchSpan).start });
  // Wide controls keep their own spans.
  expect(chip).toEqual(controls[1] as TouchSpan);
  expect(capsule).toEqual(controls[2] as TouchSpan);
  // The mic takes the whole gap after the capsule and splits the one it shares with Send.
  const between = ((controls[3] as TouchSpan).end + (controls[4] as TouchSpan).start) / 2;
  expect(mic).toEqual({ start: capsule.end, end: between });
  expect(send.start).toBe(between);
  // Send reaches out to the composer's padding: 26.4px drawn, 37.6px to tap.
  expect(send.end).toBe(bounds.end);
  expect(length(send)).toBeCloseTo(37.6);
  for (const span of [add, mic, send]) expect(length(span)).toBeGreaterThan(26.4);
});

test("a small control with room on both sides gets a centred 44px target", () => {
  const [span] = rowTouchSpans([{ start: 100, end: 126 }], { start: 0, end: 300 });
  expect(span).toEqual({ start: 91, end: 135 });
});

test("near an edge the target shifts toward the open side instead of shrinking", () => {
  const [span] = rowTouchSpans([{ start: 12, end: 38 }], { start: 8, end: 300 });
  expect(span).toEqual({ start: 8, end: 52 });
});

test("a control already 44px long keeps its own span", () => {
  expect(rowTouchSpans([{ start: 10, end: 60 }], { start: 0, end: 300 })).toEqual([{ start: 10, end: 60 }]);
});

test("the vertical target of a 0.6-scaled control is 44px, leaning down where the gap above is short", () => {
  // A 44px control at 0.6 is 26.4px tall: 8.8px short of 44 on each side, with 8px free above it.
  const [span] = rowTouchSpans([{ start: 500, end: 526.4 }], {
    start: 500 - ROW_TOUCH_ROOM_ABOVE_PX,
    end: 526.4 + ROW_TOUCH_ROOM_PX,
  });
  expect(span?.start).toBe(500 - ROW_TOUCH_ROOM_ABOVE_PX);
  expect(length(span as TouchSpan)).toBeCloseTo(MIN_TOUCH_TARGET_PX);
});
