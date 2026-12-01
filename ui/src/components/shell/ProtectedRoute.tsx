import { useEffect, useState } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { type AuthEntryPath, buildLoginPathWithReturnTo } from "@/lib/auth-return-to";
import { buildDocsAttributionLoginPath } from "@/lib/docs-attribution";
import { canTryMarketplaceSilentSignIn, tryMarketplaceSilentSignIn } from "@/lib/marketplace-silent-sign-in";
import { LOGIN_PATH } from "@/lib/new-task-draft";
import { useAuthStore } from "@/stores/auth-store";

function AuthLoading() {
  return (
    <div className="flex items-center justify-center h-screen bg-muted">
      <div className="w-6 h-6 border-2 border-foreground border-t-transparent rounded-full animate-spin" />
    </div>
  );
}

/**
 * Where a guarded route sends a signed-out visitor. First comes this tab's one
 * silent Marketplace sign-in attempt; the loading state holds
 * meanwhile, so a visitor who does get signed in never sees the login page flash.
 */
export function SignedOutRedirect({ to }: { to: string }) {
  const location = useLocation();
  const [trying, setTrying] = useState(() => canTryMarketplaceSilentSignIn(location.pathname));

  useEffect(() => {
    if (!trying) return;
    let active = true;
    void tryMarketplaceSilentSignIn(location).then((redirecting) => {
      if (active && !redirecting) setTrying(false);
    });
    return () => {
      active = false;
    };
  }, [trying, location]);

  if (trying) return <AuthLoading />;
  return <Navigate to={to} replace />;
}

/**
 * The sign-in address for a signed-out visit. The page they asked for always wins after sign-in;
 * a docs referral on that URL rides along on the sign-in address so the docs funnel still counts it.
 */
export function signedOutLoginPath(pathname: string, search: string, authPath: AuthEntryPath = LOGIN_PATH): string {
  const attemptedPath = buildLoginPathWithReturnTo(`${pathname}${search}`, authPath);
  const docsLoginPath = buildDocsAttributionLoginPath(new URLSearchParams(search));
  if (!attemptedPath) return docsLoginPath ?? authPath;
  if (!docsLoginPath) return attemptedPath;
  const query = new URLSearchParams(attemptedPath.slice(attemptedPath.indexOf("?") + 1));
  for (const [key, value] of new URLSearchParams(docsLoginPath.slice(docsLoginPath.indexOf("?") + 1))) {
    query.set(key, value);
  }
  return `${authPath}?${query.toString()}`;
}

/**
 * Renders `children` for a signed-in visitor. A signed-out one goes to the auth
 * page at `signedOutTo` (sign in by default; signup for pages meant for new people).
 */
export function ProtectedRoute({
  children,
  requiredRole,
  signedOutTo = LOGIN_PATH,
}: {
  children: React.ReactNode;
  requiredRole?: string;
  signedOutTo?: AuthEntryPath;
}) {
  const location = useLocation();
  const user = useAuthStore((s) => s.user);
  const isLoading = useAuthStore((s) => s.isLoading);

  if (isLoading) return <AuthLoading />;

  if (!user) {
    // The page they asked for travels with them, so signing in lands there.
    return <SignedOutRedirect to={signedOutLoginPath(location.pathname, location.search, signedOutTo)} />;
  }

  if (requiredRole === "admin" && user.role !== "admin") {
    return <Navigate to="/" replace />;
  }

  return children;
}

/**
 * Compatibility wrapper for the old Projects rollout gate. Projects are
 * globally enabled now; auth still lives in the parent `ProtectedRoute`.
 */
export function RequireProjectsFlag({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
