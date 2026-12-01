import type { Viewport } from "@/stores/preview-store";

/**
 * Fixed CSS width the tablet / mobile device previews render at, so the site
 * sees the intended breakpoint regardless of the panel width; the iframe is then
 * scaled (CSS transform) down to fit the panel (never up) and centered.
 */
export const PREVIEW_RENDER_WIDTHS: Record<Exclude<Viewport, "desktop">, number> = {
  tablet: 768,
  mobile: 375,
};

/** Minimum desktop render width, so a small window still shows the desktop layout. */
export const PREVIEW_DESKTOP_REFERENCE_WIDTH = 1280;

/**
 * CSS width to render a given viewport at before scaling.
 *
 * Tablet/mobile use their fixed device width. Desktop uses the **window** width
 * (clamped to a 1280 minimum) — NOT the preview panel width. This is the key to
 * a split preview that matches fullscreen: both render the desktop layout at the
 * same window width, so the split panel is literally the fullscreen layout
 * scaled down (identical proportions), instead of the site reflowing to a
 * narrower breakpoint inside the panel.
 */
export function resolvePreviewRenderWidth(viewport: Viewport, windowWidth: number): number {
  if (viewport !== "desktop") return PREVIEW_RENDER_WIDTHS[viewport];
  const safeWindow = Number.isFinite(windowWidth) && windowWidth > 0 ? windowWidth : 0;
  return Math.max(safeWindow, PREVIEW_DESKTOP_REFERENCE_WIDTH);
}

/**
 * Scale factor that fits a `viewportWidth`-wide render into a `panelWidth`-wide
 * panel: `min(1, panelWidth / viewportWidth)`. Never upscales past 1, so a
 * tablet/mobile render shows at its native size when the panel is wide enough
 * and only shrinks when the panel is narrower. Returns 1 for non-positive /
 * non-finite inputs (pre-measurement).
 */
export function computePreviewScale(panelWidth: number, viewportWidth: number): number {
  if (!Number.isFinite(panelWidth) || panelWidth <= 0) return 1;
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return 1;
  return Math.min(1, panelWidth / viewportWidth);
}
