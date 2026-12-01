import { useSyncExternalStore } from "react";

/**
 * A phone held sideways: the JS twin of the `phone-landscape` CSS variant in
 * index.css (a test keeps the two identical). Only for presentation a class
 * cannot swap — a menu that must become a sheet because a ~440px-tall screen
 * leaves an anchored dropdown room for three rows.
 */
export const PHONE_LANDSCAPE_VIEWPORT_QUERY =
  "(pointer: coarse) and (min-width: 600px) and (max-width: 1024px) and (max-height: 500px)";

function isPhoneLandscape(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(PHONE_LANDSCAPE_VIEWPORT_QUERY).matches;
}

function subscribe(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia(PHONE_LANDSCAPE_VIEWPORT_QUERY);
  query.addEventListener("change", onChange);
  // A rotation in a standalone WebKit app does not always deliver `change`;
  // `resize` is one more chance to ask the same question.
  window.addEventListener("resize", onChange);
  return () => {
    query.removeEventListener("change", onChange);
    window.removeEventListener("resize", onChange);
  };
}

export function usePhoneLandscape(): boolean {
  return useSyncExternalStore(subscribe, isPhoneLandscape, () => false);
}
