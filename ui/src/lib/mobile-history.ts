/**
 * How a mobile surface spends browser history.
 *
 * On a phone a view switch inside a surface — a tab row, a pushed panel — is a
 * change of what the surface shows, not a place the user travelled to. Giving
 * it a history entry makes the back arrow step through views instead of
 * leaving, and a surface that opens views by pushing but closes them by pushing
 * again traps the user between the two. Desktop keeps pushed entries.
 */
export function mobileHistoryNavOptions(mobileViewport: boolean): { replace: boolean } {
  return { replace: mobileViewport };
}

/** react-router's history index, or undefined when it cannot be read. */
export function readHistoryIndex(): number | undefined {
  const state = window.history.state as { idx?: unknown } | null;
  return typeof state?.idx === "number" ? state.idx : undefined;
}

/**
 * Whether leaving this surface has to fall back to a known home rather than pop.
 *
 * A cold launch or a shared link has nothing behind it. Mobile view switches
 * replace the entry, which swaps out the "default" location key, so the history
 * index — 0 on the first entry, preserved across replaces — is the signal that
 * survives. An unreadable index falls back too: walking the user out of the app
 * is worse than an extra step home.
 */
export function leavesSurfaceToFallback({
  locationKey,
  historyIndex,
}: {
  locationKey: string;
  historyIndex: number | undefined;
}): boolean {
  return locationKey === "default" || historyIndex === undefined || historyIndex === 0;
}
