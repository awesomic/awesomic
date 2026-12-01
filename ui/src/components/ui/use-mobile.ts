import * as React from "react";

const MOBILE_BREAKPOINT = 768;

/**
 * A phone in landscape is wider than the tablet breakpoint (852-956px) while
 * being only ~400px tall, so a width-only predicate hands it the desktop shell:
 * a 256px sidebar, the desktop header and modal dialogs inside a 400px-tall
 * screen. Height is therefore part of the question — narrow OR short is a
 * phone — with a width ceiling so a laptop window that is merely short
 * (docked devtools, a split screen) keeps the desktop shell.
 */
const PHONE_LANDSCAPE_MAX_HEIGHT = 500;
const PHONE_LANDSCAPE_MAX_WIDTH = 1024;

export const MOBILE_VIEWPORT_QUERY =
  `(max-width: ${MOBILE_BREAKPOINT - 1}px), ` +
  `(max-height: ${PHONE_LANDSCAPE_MAX_HEIGHT}px) and (max-width: ${PHONE_LANDSCAPE_MAX_WIDTH}px)`;

/**
 * The single source of truth for "is this a phone?". It reads the media query
 * itself: `matchMedia` resolves against the layout viewport, while
 * `window.innerWidth` resolves against the visual viewport and, in a standalone
 * WebKit app, can still report the pre-rotation size after a device rotation.
 */
export function isMobileViewport(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(MOBILE_VIEWPORT_QUERY).matches;
}

/**
 * The media query is the answer; `resize` and `orientationchange` are only
 * extra chances to ask it. A rotation that delivers one and not the other used
 * to leave the shell in the wrong layout with nothing to correct it — and the
 * store re-reads the same query either way, so a redundant wake-up costs a
 * comparison and never a render.
 */
function subscribeToMobileViewport(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia(MOBILE_VIEWPORT_QUERY);
  query.addEventListener("change", onChange);
  window.addEventListener("resize", onChange);
  window.addEventListener("orientationchange", onChange);
  return () => {
    query.removeEventListener("change", onChange);
    window.removeEventListener("resize", onChange);
    window.removeEventListener("orientationchange", onChange);
  };
}

export function useIsMobile(): boolean {
  return React.useSyncExternalStore(subscribeToMobileViewport, isMobileViewport, () => false);
}

/**
 * A touch tablet held upright — an iPad in portrait or in a Split View pane —
 * is not a phone, but it is too narrow for a docked 256px sidebar beside the
 * work: an 820px iPad Air in portrait was left with a ~380px column. Such a
 * screen keeps the desktop shell and slides the sidebar over the content as a
 * drawer, the way iPadOS's own apps do. The band starts where the phone
 * predicate ends and stops below the narrowest iPad held sideways (1133px), so
 * a landscape iPad keeps the sidebar docked. `pointer: coarse` keeps a merely
 * narrow desktop window exactly as it was.
 */
const TABLET_COMPACT_MAX_WIDTH = 1099;

export const TABLET_COMPACT_VIEWPORT_QUERY =
  `(min-width: ${MOBILE_BREAKPOINT}px) and (max-width: ${TABLET_COMPACT_MAX_WIDTH}px) and ` +
  `(min-height: ${PHONE_LANDSCAPE_MAX_HEIGHT + 1}px) and (pointer: coarse)`;

function isTabletCompactViewport(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(TABLET_COMPACT_VIEWPORT_QUERY).matches;
}

function subscribeToTabletCompactViewport(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia(TABLET_COMPACT_VIEWPORT_QUERY);
  query.addEventListener("change", onChange);
  window.addEventListener("resize", onChange);
  window.addEventListener("orientationchange", onChange);
  return () => {
    query.removeEventListener("change", onChange);
    window.removeEventListener("resize", onChange);
    window.removeEventListener("orientationchange", onChange);
  };
}

export function useIsTabletCompact(): boolean {
  return React.useSyncExternalStore(subscribeToTabletCompactViewport, isTabletCompactViewport, () => false);
}
