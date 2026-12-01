import { type MutableRefObject, useEffect, useRef } from "react";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { useAuthStore } from "@/stores/auth-store";

/** The fields of a `storage` event this hook reads, plus this tab's own sign-in state. */
export interface AuthStorageChange {
  key: string | null;
  newValue: string | null;
  signedIn: boolean;
}

/**
 * Whether another tab's storage write means this tab should look for a session.
 *
 * Only a signed-out tab adopts one. A signed-in tab switching accounts under the
 * user, and a sign-out spreading to other tabs, both retire warm data and are
 * left out on purpose.
 *
 * Exported so the conditions are asserted against the same function the hook runs.
 */
export function shouldAdoptSessionFromOtherTab(change: AuthStorageChange): boolean {
  if (change.key !== STORAGE_KEYS.authToken) return false;
  if (!change.newValue) return false;
  return !change.signedIn;
}

/**
 * Whether a sign-in page was signed out when another tab wrote a session, so that session is not one this
 * tab made. The `storage` event fires only in the tabs that did not write the token, which makes it the
 * one exact signal: a tab that signs in itself never gets it. It answers synchronously, ahead of the
 * session check that follows, so an effect that sees the new user can already tell where it came from.
 *
 * The email-verification link signs the visitor in on the tab that opened it, which resumes what they
 * started signed out. Any other signed-out sign-in tab (one left on "Sign in", a reloaded sign-up) adopts
 * the same session a moment earlier and must not spend the one-shot stashes meant for that tab.
 */
export function useSessionFromOtherTab(): MutableRefObject<boolean> {
  const fromOtherTab = useRef(false);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onStorage = (event: StorageEvent): void => {
      const signedIn = Boolean(useAuthStore.getState().user);
      if (shouldAdoptSessionFromOtherTab({ key: event.key, newValue: event.newValue, signedIn })) {
        fromOtherTab.current = true;
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  return fromOtherTab;
}
