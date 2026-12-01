import { useEffect } from "react";
import { useAuthStore } from "@/stores/auth-store";

/**
 * How long a returning tab waits before it is worth asking the server whether the
 * session is still there. Long enough that flicking between windows does not
 * spend a request per switch, short enough that a user back from lunch finds out
 * before they type.
 */
export const MIN_RECHECK_GAP_MS = 60_000;

/** The two facts a visibility event carries, and the clock the throttle reads. */
export interface FocusRecheckInput {
  /** The tab was actually backgrounded since the last event, not just re-emitted `visible`. */
  wentHidden: boolean;
  signedIn: boolean;
  lastCheckedAt: number;
  now: number;
}

/**
 * Whether coming back to the foreground is worth one `/auth/me`.
 *
 * Exported so the conditions are asserted against the same function the hook
 * runs, rather than against a copy of it that can drift.
 */
export function shouldRecheckSessionOnFocus(input: FocusRecheckInput): boolean {
  if (!input.wentHidden) return false;
  if (!input.signedIn) return false;
  return input.now - input.lastCheckedAt >= MIN_RECHECK_GAP_MS;
}

/**
 * Re-check the session when a tab comes back to the foreground.
 *
 * A session cookie expires on a timer the open tab never sees. Without this, the
 * page keeps rendering as signed in — every control enabled, the composer ready —
 * and the first thing the user does fails. Checking on the way back means the app
 * has already sent them to sign-in by the time they click.
 *
 * A tab that never went hidden is not a return, a signed-out visitor has no
 * session to re-check, and the gap means a user alt-tabbing through twenty
 * windows does not issue twenty requests.
 */
export function useSessionFocusRecheck(): void {
  useEffect(() => {
    if (typeof document === "undefined") return;
    let wentHidden = false;
    let lastCheckedAt = 0;

    const onVisibilityChange = (): void => {
      if (document.visibilityState === "hidden") {
        wentHidden = true;
        return;
      }
      if (
        !shouldRecheckSessionOnFocus({
          wentHidden,
          signedIn: Boolean(useAuthStore.getState().user),
          lastCheckedAt,
          now: Date.now(),
        })
      ) {
        wentHidden = false;
        return;
      }
      wentHidden = false;
      lastCheckedAt = Date.now();
      // `revalidateSession`, not `checkSession`: this runs against a mounted app,
      // and `checkSession` raises `isLoading`, which makes `StudioRootShell`
      // swap `<Outlet/>` for a spinner. That unmounts the whole tree — open
      // dialogs, scroll position, uploads in flight — every time a tab comes
      // back, to learn the session was fine.
      void useAuthStore.getState().revalidateSession();
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);
}
