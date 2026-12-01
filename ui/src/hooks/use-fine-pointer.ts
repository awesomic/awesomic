import { useSyncExternalStore } from "react";

export const FINE_POINTER_QUERY = "(pointer: fine)";

/**
 * Whether the primary pointer can hit a small target. A coarse pointer owns
 * vertical scrolling, so surfaces that would claim a drag gesture from it have
 * to offer a different path instead of fighting the scroll.
 *
 * An environment without `matchMedia` answers "fine": losing a desktop
 * affordance is worse than offering one a touch device will not reach.
 */
export function prefersFinePointer(matchMedia: ((query: string) => { matches: boolean }) | undefined): boolean {
  if (typeof matchMedia !== "function") return true;
  try {
    return matchMedia(FINE_POINTER_QUERY).matches;
  } catch {
    return true;
  }
}

function subscribeToFinePointer(onChange: () => void): () => void {
  const query = globalThis.matchMedia?.(FINE_POINTER_QUERY);
  if (!query?.addEventListener) return () => {};
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

/** Subscribes to the `(pointer: fine)` media query. */
export function useFinePointer(): boolean {
  return useSyncExternalStore(
    subscribeToFinePointer,
    () => prefersFinePointer(globalThis.matchMedia?.bind(globalThis)),
    () => true,
  );
}
