import { useEffect } from "react";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { followImpersonationChangedElsewhere, useAuthStore } from "@/stores/auth-store";
import { shouldAdoptSessionFromOtherTab } from "./use-session-from-other-tab";

/** The fields of a `storage` event this hook reads, plus the session this tab shows. */
export interface ImpersonationStorageChange {
  key: string | null;
  newValue: string | null;
  isImpersonating: boolean;
  /** The token of the session this tab shows — not the shared one, which just changed. */
  token: string | null;
}

/**
 * Whether another tab replaced the shared session under this one while this tab
 * was showing someone else.
 *
 * The token every tab shares is what the requests carry, so a tab that had the
 * admin open when another tab started an impersonation is already acting as the
 * client without saying so. A signed-out tab adopts a new session on its own
 * (`shouldAdoptSessionFromOtherTab`), so only a signed-in tab is left here.
 */
export function sharedSessionReplacedUnderThisTab(change: {
  key: string | null;
  newValue: string | null;
  signedIn: boolean;
  token: string | null;
}): boolean {
  if (!change.signedIn) return false;
  if (change.key !== null && change.key !== STORAGE_KEYS.authToken) return false;
  if (!change.newValue) return false;
  return change.newValue !== change.token;
}

/**
 * Whether another tab's write ended or replaced the impersonation this tab shows.
 *
 * The token is shared, so once another tab ends the impersonation (removing it)
 * or another session takes its place (the admin back from an exit, a new
 * sign-in), this tab's requests no longer carry its own session while its
 * screen still shows the client. A whole-storage clear (`key: null`) is a
 * removal too.
 *
 * Exported so the conditions are asserted against the same function the hook runs.
 */
export function impersonationChangedByOtherTab(change: ImpersonationStorageChange): boolean {
  if (!change.isImpersonating) return false;
  if (change.key !== null && change.key !== STORAGE_KEYS.authToken) return false;
  return change.newValue !== change.token;
}

/**
 * Let a signed-out tab notice a sign-in made in another tab, and an
 * impersonating tab notice that another tab ended or replaced its session.
 *
 * The session token lives in `localStorage`, shared by every tab, but each tab
 * checks the session once, at boot. The email verification link opens in a new
 * tab and signs the user in there, so the tab they signed up from kept showing
 * "Email not verified" over a session that was already valid. The `storage`
 * event fires only in the tabs that did not write the token — exactly the ones
 * that need to look — and the check they run is the boot check, so the tab ends
 * up where a reload would put it. The boot check raises `isLoading`, which is
 * why a signed-in tab must never reach it from here; a signed-out tab has no
 * app mounted for that spinner to tear down.
 */
export function useAuthTabSync(): void {
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onStorage = (event: StorageEvent): void => {
      const { isImpersonating, token, user } = useAuthStore.getState();
      if (impersonationChangedByOtherTab({ key: event.key, newValue: event.newValue, isImpersonating, token })) {
        void followImpersonationChangedElsewhere();
        return;
      }
      if (
        sharedSessionReplacedUnderThisTab({
          key: event.key,
          newValue: event.newValue,
          signedIn: Boolean(user),
          token,
        })
      ) {
        // Another tab replaced the shared session under this one. When that
        // session is an impersonation, this tab is acting as the client with no
        // banner and no exit; `checkSession` adopts it, and only that case.
        void useAuthStore.getState().checkSession({ onlyIfImpersonation: true });
        return;
      }
      const signedIn = Boolean(useAuthStore.getState().user);
      if (!shouldAdoptSessionFromOtherTab({ key: event.key, newValue: event.newValue, signedIn })) return;
      void useAuthStore.getState().checkSession();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
}

export { type AuthStorageChange, shouldAdoptSessionFromOtherTab } from "./use-session-from-other-tab";
