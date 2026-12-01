import { isConnectOwnedPath } from "./connect-return-to";
import { LOGIN_PATH, type SIGNUP_PATH } from "./new-task-draft";
import { isSameOriginPath } from "./same-origin-path";
import { STORAGE_KEYS } from "./storage-keys";

/** The two addresses of the auth page: sign in, or create an account. */
export type AuthEntryPath = typeof LOGIN_PATH | typeof SIGNUP_PATH;

/** The query key a guarded route hands the attempted path to the sign-in page with. */
export const AUTH_RETURN_TO_QUERY = "returnTo";

/** How long the attempted path survives the email-verification hop. */
const TTL_MS = 60 * 60 * 1000;

/**
 * The path a signed-out visitor was trying to reach, when it is safe to follow:
 * a same-origin path this app owns, and not one the connect flow decides on
 * (a refused connect handoff stays refused).
 */
export function readAuthReturnTo(params?: URLSearchParams): string | null {
  const raw = params?.get(AUTH_RETURN_TO_QUERY);
  if (!raw || !isSameOriginPath(raw) || isConnectOwnedPath(raw)) return null;
  return raw;
}

/**
 * The sign-in address that resumes the attempted path. `null` when the path is
 * not one this app may navigate to. A page meant for new people (a workshop
 * link) opens the same auth page on its signup address instead.
 */
export function buildLoginPathWithReturnTo(path: string, authPath: AuthEntryPath = LOGIN_PATH): string | null {
  if (!isSameOriginPath(path)) return null;
  return `${authPath}?${new URLSearchParams({ [AUTH_RETURN_TO_QUERY]: path }).toString()}`;
}

/**
 * Remember the attempted path across the email-verification hop: that link
 * opens a new page load, which loses the query the sign-in page carried.
 */
export function stashAuthReturnTo(path: string | null, storage: Pick<Storage, "setItem"> = localStorage): void {
  if (!path || !isSameOriginPath(path)) return;
  try {
    storage.setItem(STORAGE_KEYS.authReturnTo, JSON.stringify({ path, expiresAt: Date.now() + TTL_MS }));
  } catch {
    /* storage unavailable: the path is simply not remembered */
  }
}

/** The remembered attempted path, once. */
export function consumeAuthReturnTo(storage: Pick<Storage, "getItem" | "removeItem"> = localStorage): string | null {
  try {
    const raw = storage.getItem(STORAGE_KEYS.authReturnTo);
    storage.removeItem(STORAGE_KEYS.authReturnTo);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<{ path: string; expiresAt: number }>;
    if (typeof parsed.path !== "string" || typeof parsed.expiresAt !== "number" || parsed.expiresAt < Date.now()) {
      return null;
    }
    return isSameOriginPath(parsed.path) ? parsed.path : null;
  } catch {
    return null;
  }
}
