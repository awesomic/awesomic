import { useSyncExternalStore } from "react";

const LANDSCAPE_QUERY = "(orientation: landscape)";

function isLandscape(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(LANDSCAPE_QUERY).matches;
}

/**
 * The query is the answer; `resize` and `orientationchange` are only extra
 * chances to ask it. Same subscription as `ui/use-mobile`, for the failure
 * recorded there: a rotation that delivers one event and not the other left the
 * shell in the wrong layout with nothing to correct it.
 */
function subscribe(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia(LANDSCAPE_QUERY);
  query.addEventListener("change", onChange);
  window.addEventListener("resize", onChange);
  window.addEventListener("orientationchange", onChange);
  return () => {
    query.removeEventListener("change", onChange);
    window.removeEventListener("resize", onChange);
    window.removeEventListener("orientationchange", onChange);
  };
}

/**
 * Which way the phone is held. "Is this a phone" is not asked here — that is
 * `ui/use-mobile`, which already counts a phone held sideways and which the
 * `phone:` CSS variants are kept in step with.
 */
export function useIsLandscape(): boolean {
  return useSyncExternalStore(subscribe, isLandscape, () => false);
}
