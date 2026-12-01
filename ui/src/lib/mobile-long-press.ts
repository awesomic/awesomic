export const LONG_PRESS_DELAY_MS = 450;
export const LONG_PRESS_SLOP_PX = 8;

export type LongPressPoint = { x: number; y: number };
export type PressDecision = "arm" | "cancel" | "hold";

function hasLeftPressSlop(start: LongPressPoint, current: LongPressPoint): boolean {
  return Math.abs(current.x - start.x) > LONG_PRESS_SLOP_PX || Math.abs(current.y - start.y) > LONG_PRESS_SLOP_PX;
}

/**
 * A press arms on one finger only. A second finger means a pinch or a two-finger
 * scroll, and it must cancel an armed press rather than be ignored — otherwise
 * the timer still fires mid-pinch and a peek appears unasked.
 */
export function decidePressStart(touchCount: number): Extract<PressDecision, "arm" | "cancel"> {
  return touchCount === 1 ? "arm" : "cancel";
}

/**
 * An armed press survives jitter but not travel: past the slop the gesture reads
 * as a scroll or a swipe. The threshold matches the swipe deadzone, which keeps
 * one gesture from stealing the other's intent.
 */
export function decidePressMove(
  touchCount: number,
  start: LongPressPoint,
  current: LongPressPoint,
): Extract<PressDecision, "cancel" | "hold"> {
  if (touchCount !== 1) return "cancel";
  return hasLeftPressSlop(start, current) ? "cancel" : "hold";
}

/**
 * The click a browser synthesises after a press must be swallowed once, or the
 * row both peeks and navigates. Returns whether this click belongs to a press
 * that already fired, and clears the flag so the next click passes through.
 */
export function consumePressClick(state: { fired: boolean }): boolean {
  if (!state.fired) return false;
  state.fired = false;
  return true;
}
