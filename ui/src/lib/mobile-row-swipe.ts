export const SWIPE_DEADZONE_PX = 8;
export const SWIPE_DIRECTION_LOCK_RATIO = 1.2;
export const SWIPE_FLICK_VELOCITY = 0.4;
export const SWIPE_COMMIT_RATIO = 0.45;
export const SWIPE_COMMIT_OVERSHOOT_PX = 10;
export const SWIPE_RESISTANCE = 0.55;

/**
 * The strip along the screen's left edge belongs to the back gesture. A drag that
 * starts in it is the finger of a back swipe, never a swipe on whatever row the
 * list shows under it once the page has changed.
 */
export const SWIPE_BACK_EDGE_PX = 24;

export function startsInBackEdge(clientX: number): boolean {
  return clientX >= 0 && clientX <= SWIPE_BACK_EDGE_PX;
}

export type SwipeSide = "leading" | "trailing";
export type SwipeRelease = { kind: "closed" } | { kind: "rest"; side: SwipeSide } | { kind: "commit"; side: SwipeSide };

export function isHorizontalGesture(dx: number, dy: number): boolean {
  return Math.abs(dx) > Math.abs(dy) * SWIPE_DIRECTION_LOCK_RATIO;
}

export function swipeSideOf(dx: number): SwipeSide {
  return dx < 0 ? "trailing" : "leading";
}

/**
 * Travel for a live drag: free until the action pane is fully uncovered, then
 * damped so the row keeps moving under the finger without running off screen.
 */
export function resolveSwipeOffset(dx: number, restWidth: number): number {
  const distance = Math.abs(dx);
  const damped = distance <= restWidth ? distance : restWidth + (distance - restWidth) * SWIPE_RESISTANCE;
  return dx < 0 ? -damped : damped;
}

/** True once a release would run the side's primary action outright. */
export function isCommitDistance(dx: number, rowWidth: number, restWidth: number): boolean {
  if (rowWidth <= 0) return false;
  const commitDistance = Math.max(rowWidth * SWIPE_COMMIT_RATIO, restWidth + SWIPE_COMMIT_OVERSHOOT_PX);
  return Math.abs(dx) >= commitDistance;
}

export function resolveSwipeRelease(dx: number, velocity: number, restWidth: number, rowWidth: number): SwipeRelease {
  const distance = Math.abs(dx);
  if (distance < SWIPE_DEADZONE_PX) return { kind: "closed" };
  const side = swipeSideOf(dx);
  if (isCommitDistance(dx, rowWidth, restWidth)) return { kind: "commit", side };
  const opening = dx < 0 ? velocity < -SWIPE_FLICK_VELOCITY : velocity > SWIPE_FLICK_VELOCITY;
  const closing = dx < 0 ? velocity > SWIPE_FLICK_VELOCITY : velocity < -SWIPE_FLICK_VELOCITY;
  if (closing) return { kind: "closed" };
  if (opening || distance >= restWidth / 2) return { kind: "rest", side };
  return { kind: "closed" };
}
