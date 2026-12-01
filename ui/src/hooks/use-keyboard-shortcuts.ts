import { useEffect, useRef } from "react";

/**
 * Pure key-event dispatcher — exported for testing without a DOM.
 *
 * Matches `event.key` against the map. Returns `true` when a handler fired.
 * Special key `"Escape"` works as expected; alphanumerics are case-sensitive
 * so pass `"a"` to match lowercase, `"A"` for shift+a.
 */
export function dispatchKey(event: KeyboardEvent, map: Record<string, () => void>): boolean {
  const handler = map[event.key];
  if (!handler) return false;
  handler();
  return true;
}

/**
 * Register a document-level `keydown` listener that dispatches through `map`.
 * The map is ref-backed so consumers can pass a fresh object each render
 * without resubscribing.
 */
export function useKeyboardShortcuts(map: Record<string, () => void>): void {
  const mapRef = useRef(map);
  mapRef.current = map;
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (dispatchKey(ev, mapRef.current)) ev.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

/** Convenience wrapper around `useKeyboardShortcuts` for the common Escape case. */
export function useEscapeKey(cb: () => void): void {
  const cbRef = useRef(cb);
  cbRef.current = cb;
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") cbRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
