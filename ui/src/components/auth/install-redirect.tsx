import type { ReactNode } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { useInstallRequired } from "@/lib/install-state";
import { LoginPage } from "@/pages/LoginPage";

/** Sign-in and sign-up wait for the owner: a Studio with no account sends both to /install. */
export function RedirectWhileInstallRequired({ children }: { children: ReactNode }) {
  const required = useInstallRequired();
  const location = useLocation();
  if (required) return <Navigate to={`/install${location.hash}`} replace />;
  return <>{children}</>;
}

/** The /login route: the sign-in page, or /install while the Studio has no account. */
export function LoginRoute() {
  return (
    <RedirectWhileInstallRequired>
      <LoginPage />
    </RedirectWhileInstallRequired>
  );
}
