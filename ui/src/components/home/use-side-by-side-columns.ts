import { useSyncExternalStore } from "react";
import { SIDE_BY_SIDE_COLUMNS_QUERY } from "./use-home-card-drag";

function subscribe(onChange: () => void): () => void {
  const query = globalThis.matchMedia?.(SIDE_BY_SIDE_COLUMNS_QUERY);
  if (!query?.addEventListener) return () => {};
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

/**
 * Whether the board shows its three columns side by side (`lg`). The phone-only "All" results list
 * is not mounted there at all: hidden with CSS it would still duplicate every matching card, and
 * its copies would come first in the DOM for anything that looks a card up by id.
 */
export function useSideBySideColumns(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => globalThis.matchMedia?.(SIDE_BY_SIDE_COLUMNS_QUERY).matches ?? false,
    () => false,
  );
}
