import type { BrowserState } from "@/browser/service-contract.ts";
import { hostBelongsToSite } from "./registrable-domain.ts";

/** A saved browser session never exceeds this much plaintext JSON. */
export const BROWSER_STATE_MAX_BYTES = 4 * 1024 * 1024;

interface CappedState {
  json: string;
  /** What had to go to fit; counts only, safe to log. */
  dropped: { local_storage_origins: number; cookies: number };
}

/**
 * Serializes a browser state within `maxBytes`. Over the cap, local storage goes
 * first (sites keep logins in cookies far more often), then cookies, soonest
 * expiry first — session cookies (no expiry) are usually the sign-in itself and
 * go last. Open tabs are always kept.
 */
export function capBrowserState(state: BrowserState, maxBytes: number = BROWSER_STATE_MAX_BYTES): CappedState {
  const dropped = { local_storage_origins: 0, cookies: 0 };
  let json = JSON.stringify(state);
  if (byteLength(json) <= maxBytes) return { json, dropped };

  dropped.local_storage_origins = state.local_storage.length;
  const withoutStorage: BrowserState = { ...state, local_storage: [] };
  json = JSON.stringify(withoutStorage);
  if (byteLength(json) <= maxBytes) return { json, dropped };

  // Soonest-expiring first; session cookies (expires -1 or absent) last.
  const order = withoutStorage.cookies
    .map((cookie, index) => ({
      index,
      expires: cookie.expires !== undefined && cookie.expires > 0 ? cookie.expires : Infinity,
    }))
    .sort((a, b) => a.expires - b.expires || a.index - b.index);
  let size = byteLength(json);
  const removed = new Set<number>();
  for (const { index } of order) {
    if (size <= maxBytes) {
      // The running estimate can be a separator off; confirm on the real JSON.
      json = JSON.stringify({ ...withoutStorage, cookies: withoutStorage.cookies.filter((_, i) => !removed.has(i)) });
      if (byteLength(json) <= maxBytes) break;
    }
    // The cookie's JSON plus the comma that separated it.
    size -= byteLength(JSON.stringify(withoutStorage.cookies[index])) + 1;
    removed.add(index);
  }
  json = JSON.stringify({ ...withoutStorage, cookies: withoutStorage.cookies.filter((_, i) => !removed.has(i)) });
  dropped.cookies = removed.size;
  return { json, dropped };
}

/** The state with every cookie and storage origin of `site` (and its subdomains) removed. */
export function stateWithoutSite(state: BrowserState, site: string): BrowserState {
  return {
    ...state,
    cookies: state.cookies.filter((cookie) => !hostBelongsToSite(cookie.domain, site)),
    local_storage: state.local_storage.filter((entry) => !originBelongsToSite(entry.origin, site)),
  };
}

function originBelongsToSite(origin: string, site: string): boolean {
  try {
    return hostBelongsToSite(new URL(origin).hostname, site);
  } catch {
    return false;
  }
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}
