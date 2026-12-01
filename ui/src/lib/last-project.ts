/**
 * Last-visited project persistence. Backed by `localStorage`. Used by
 * the post-login redirect so returning users land where they left off
 * (FINAL-PLAN §4.4 T1.B.5). Pure functions — safe to import from stores.
 */

import { STORAGE_KEYS } from "./storage-keys";
import { isUuid } from "./uuid";

/** Write or clear the last-visited project id. Swallows quota/security errors. */
export function rememberLastProject(id: string | null): void {
  try {
    if (id) localStorage.setItem(STORAGE_KEYS.lastProjectId, id);
    else localStorage.removeItem(STORAGE_KEYS.lastProjectId);
  } catch {
    /* storage unavailable — fine; post-login will land on /projects. */
  }
}

/** Read the last-visited project id. Returns null when unset, storage is locked, or
 * the stored value is not a valid UUID (guards against localStorage tampering / path injection). */
export function readLastProject(): string | null {
  try {
    const id = localStorage.getItem(STORAGE_KEYS.lastProjectId);
    return id && isUuid(id) ? id : null;
  } catch {
    return null;
  }
}
