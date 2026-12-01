/**
 * Clamp a desired right-panel fraction (panel width / container width) so the
 * chat (left) keeps at least `minLeftPx` and the panel (right) keeps at least
 * `minRightPx`. Returns the clamped fraction in [0, 1].
 */
export function clampPanelFraction(
  containerPx: number,
  desiredFraction: number,
  minLeftPx: number,
  minRightPx: number,
): number {
  if (!Number.isFinite(containerPx) || containerPx <= 0) return desiredFraction;

  const desiredPanel = desiredFraction * containerPx;
  const maxPanel = containerPx - minLeftPx;
  const minPanel = minRightPx;

  // Container too small to honour both minimums: just keep the panel on-screen.
  if (maxPanel <= minPanel) {
    return Math.max(0, Math.min(desiredPanel, containerPx)) / containerPx;
  }

  const clampedPanel = Math.max(minPanel, Math.min(desiredPanel, maxPanel));
  return clampedPanel / containerPx;
}

/**
 * The right-panel fraction a pinned default width asks for: the chat pinned to
 * `leftPx` (panel takes the rest) or the panel pinned to `rightPx`. Null when
 * nothing is pinned or the container is not measured yet. Unclamped — callers
 * pass the result through `clampPanelFraction`.
 */
export function pinnedDefaultFraction(
  containerPx: number,
  pin: { leftPx?: number | undefined; rightPx?: number | undefined },
): number | null {
  if (!Number.isFinite(containerPx) || containerPx <= 0) return null;
  if (pin.leftPx != null) return (containerPx - pin.leftPx) / containerPx;
  if (pin.rightPx != null) return pin.rightPx / containerPx;
  return null;
}

/**
 * A measured split container below this caller-owned threshold cannot keep two
 * useful panes side by side, so the open panel should take the full workspace.
 * An upright iPad (`tabletCompact`) always does, at any measured width: beside
 * the panel its chat would be a thin column, and the screen is in reach of a
 * thumb, not a cursor dragging a divider.
 */
export function shouldUseExclusivePanel(containerPx: number, thresholdPx: number, tabletCompact = false): boolean {
  if (tabletCompact) return true;
  return Number.isFinite(containerPx) && containerPx > 0 && containerPx < thresholdPx;
}

/**
 * Whether an exclusive panel is a touch screen's pushed page rather than a
 * squeezed desktop window. A narrow window is still a window: it keeps the
 * dialog role, the focus trap and the modal treatment, and only a phone or an
 * upright iPad (`tabletCompact`) trades those for a page you swipe back out of.
 */
export function shouldPushPanelAsPage(input: {
  exclusivePanel: boolean;
  hasBackHandler: boolean;
  mobileViewport: boolean;
  tabletCompact: boolean;
}): boolean {
  return input.exclusivePanel && input.hasBackHandler && (input.mobileViewport || input.tabletCompact);
}

/** The narrowest left pane a touch tablet's split allows. */
const TOUCH_MIN_LEFT_PX = 420;

/**
 * The left pane's (the chat's) minimum width. Under a finger on a tablet it never
 * narrows past a readable column with touch-sized controls; a mouse keeps the
 * caller's minimum, and so does a phone held sideways, whose whole width is barely
 * two such columns.
 */
export function splitMinLeftPx(input: { minLeftPx: number; finePointer: boolean; phone: boolean }): number {
  if (input.finePointer || input.phone) return input.minLeftPx;
  return Math.max(input.minLeftPx, TOUCH_MIN_LEFT_PX);
}
