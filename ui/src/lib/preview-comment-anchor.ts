/**
 * Content-space anchoring for preview comments.
 *
 * The artifact preview iframe is sandboxed `allow-scripts` only (opaque
 * cross-origin), so the parent cannot read its scroll position. The injected
 * runtime (`preview-arrow-relay.ts`) reports the iframe's live scroll + content
 * size up via `postMessage`; these pure helpers convert a viewport-relative
 * click into a content-space percentage and back into a rendered pixel offset
 * so pins track the document as it scrolls instead of sticking to the viewport.
 */

export const PREVIEW_SCROLLED_MESSAGE = "somic:preview-scrolled";

export interface PreviewScrollState {
  scrollTop: number;
  scrollLeft: number;
  scrollWidth: number;
  scrollHeight: number;
  clientWidth: number;
  clientHeight: number;
}

const SCROLL_NUMBER_FIELDS: readonly (keyof PreviewScrollState)[] = [
  "scrollTop",
  "scrollLeft",
  "scrollWidth",
  "scrollHeight",
  "clientWidth",
  "clientHeight",
];

/** Type guard for the iframe→parent scroll report. */
export function isPreviewScrolledMessage(data: unknown): data is PreviewScrollState & { type: string } {
  if (!data || typeof data !== "object") return false;
  const d = data as Record<string, unknown>;
  if (d.type !== PREVIEW_SCROLLED_MESSAGE) return false;
  return SCROLL_NUMBER_FIELDS.every((k) => typeof d[k] === "number" && Number.isFinite(d[k] as number));
}

/**
 * Map a click measured from the visible overlay's top-left into a percentage of
 * the document's scroll extent. Falls back to a viewport-relative percentage
 * when the content has no scrollable extent (keeps fixed-artboard surfaces, e.g.
 * the canvas playground, behaving exactly as before).
 */
export function clickToContentPercent(clientRel: number, scrollOffset: number, scrollSize: number): number {
  if (!(scrollSize > 0)) return 0;
  return ((clientRel + scrollOffset) / scrollSize) * 100;
}

/**
 * Map a raw screen-space click into a content-space percentage. The comment
 * overlay lives inside a CSS `zoom` wrapper (ScaledArtifactPreview), so a click
 * measured in screen px is `zoom` times the iframe's own content px — divide by
 * the scale before adding the scroll offset, otherwise pins land off by the
 * scale factor on narrow (split) panels where zoom < 1.
 */
export function screenToContentPercent(
  clientCoord: number,
  overlayOrigin: number,
  zoom: number,
  scrollOffset: number,
  scrollSize: number,
): number {
  const z = zoom || 1;
  const contentRel = (clientCoord - overlayOrigin) / z;
  return clickToContentPercent(contentRel, scrollOffset, scrollSize);
}

/**
 * Rendered pixel offset (relative to the visible overlay's top-left) for a
 * stored content-space percentage at the current scroll position. Returned in
 * the overlay's own (unscaled) content px; the `zoom` wrapper scales it to the
 * screen, so no scale factor is applied here.
 */
export function contentPercentToPx(percent: number, scrollSize: number, scrollOffset: number): number {
  return (percent / 100) * scrollSize - scrollOffset;
}

/**
 * Whether a pin rendered at (px, py) falls within the visible band (plus a
 * margin so a pin straddling the edge still shows). Used to hide pins scrolled
 * far out of view instead of stacking them at the clamped edge.
 */
export function isPinWithinViewport(
  px: number,
  py: number,
  clientWidth: number,
  clientHeight: number,
  margin = 24,
): boolean {
  return px >= -margin && px <= clientWidth + margin && py >= -margin && py <= clientHeight + margin;
}

// ───────────────────────── element anchoring ─────────────────────────
//
// Coordinate-% pins drift when the document reflows (e.g. resizing the window
// reflows the desktop layout). To keep a pin glued to the element it was placed
// on, the injected runtime hit-tests the click to a stable selector and reports
// that element's live document-space rect on every scroll/resize. The parent
// then renders the pin at the element's rect + the click's intra-element offset.

export const PREVIEW_HIT_MESSAGE = "somic:preview-hit";
export const PREVIEW_ANCHORS_MESSAGE = "somic:preview-anchors";

// parent→iframe message types (handled by the injected runtime in
// preview-arrow-relay.ts, which hardcodes the matching string literals inside
// its <script> source). Named here so the senders share one contract.
export const PREVIEW_TRACK_MESSAGE = "somic:preview-track";
export const PREVIEW_SCROLL_MESSAGE = "somic:preview-scroll";
export const PREVIEW_SCROLL_TO_MESSAGE = "somic:preview-scroll-to";
export const PREVIEW_HITTEST_MESSAGE = "somic:preview-hittest";

/** iframe→parent reply to a hit-test: the clicked element's selector + the
    click's fractional offset within it (0..1). */
export interface PreviewHit {
  requestId: string;
  selector: string;
  offsetX: number;
  offsetY: number;
  /** Visual-editor extras (ignored by comment-mode): the hit element's tag +
      its live document-space rect, so the editor can draw a hover frame without
      a second round-trip. Optional so the comment-mode guard is unaffected. */
  tag?: string;
  left?: number;
  top?: number;
  width?: number;
  height?: number;
}

/** Live document-space rect of one tracked anchor element (or found:false). */
export interface PreviewAnchorRect {
  id: string;
  found: boolean;
  left: number;
  top: number;
  width: number;
  height: number;
}

export function isPreviewHitMessage(data: unknown): data is PreviewHit & { type: string } {
  if (!data || typeof data !== "object") return false;
  const d = data as Record<string, unknown>;
  return (
    d.type === PREVIEW_HIT_MESSAGE &&
    typeof d.requestId === "string" &&
    typeof d.selector === "string" &&
    d.selector.length > 0 &&
    typeof d.offsetX === "number" &&
    Number.isFinite(d.offsetX) &&
    typeof d.offsetY === "number" &&
    Number.isFinite(d.offsetY)
  );
}

export function isPreviewAnchorsMessage(data: unknown): data is { type: string; anchors: PreviewAnchorRect[] } {
  if (!data || typeof data !== "object") return false;
  const d = data as Record<string, unknown>;
  if (d.type !== PREVIEW_ANCHORS_MESSAGE || !Array.isArray(d.anchors)) return false;
  return d.anchors.every((a) => {
    if (!a || typeof a !== "object") return false;
    const r = a as Record<string, unknown>;
    return typeof r.id === "string" && typeof r.found === "boolean";
  });
}

/**
 * Rendered overlay-px offset for an element-anchored pin: the element's live
 * document-space rect plus the click's intra-element fraction (stored as the
 * comment's x/y in 0..100), translated by the current scroll offset. Returns
 * null when the rect is missing/not-found so the caller falls back to the
 * coordinate-% path.
 */
export function anchoredPinPx(
  rect: PreviewAnchorRect | undefined,
  offsetPercentX: number,
  offsetPercentY: number,
  scrollLeft: number,
  scrollTop: number,
): { left: number; top: number } | null {
  if (!rect || !rect.found) return null;
  const docLeft = rect.left + (offsetPercentX / 100) * rect.width;
  const docTop = rect.top + (offsetPercentY / 100) * rect.height;
  return { left: docLeft - scrollLeft, top: docTop - scrollTop };
}
