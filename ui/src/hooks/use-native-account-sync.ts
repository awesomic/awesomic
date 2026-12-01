import { useEffect } from "react";
import { setNativeAccount } from "../lib/native-qr-bridge";
import { useAuthStore } from "../stores/auth-store";

/**
 * Mounted once in App: tells the app shell which account this environment is signed
 * in to, and that it is signed out after sign-out or an expired session, so the
 * Studio / Super switcher lists only environments with a sign-in. Waits for the
 * session check, so a cached user that turns out signed out is not reported.
 */
export function useNativeAccountSync(): void {
  const email = useAuthStore((state) => state.user?.email ?? null);
  const checking = useAuthStore((state) => state.isLoading);
  // An admin impersonating someone is not signed in as them: never record that email.
  const impersonating = useAuthStore((state) => state.isImpersonating);
  useEffect(() => {
    if (checking || impersonating) return;
    void setNativeAccount(email);
  }, [email, checking, impersonating]);
}
