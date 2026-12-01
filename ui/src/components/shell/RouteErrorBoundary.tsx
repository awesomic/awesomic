import { useLocation } from "react-router-dom";
import { Button } from "@/components/ui";
import { CrashReference, ErrorBoundary, isRecoverableChunkLoadError } from "./ErrorBoundary";

/**
 * An error boundary around the routed page, inside the authenticated shell.
 *
 * The app had exactly one boundary, at the root in `main.tsx`, so a render
 * error anywhere — one panel, one lazy page — replaced the entire application
 * with a full-page error, sidebar and navigation included. The user's only way
 * out was reloading the browser, and whatever they were doing elsewhere in the
 * app went with it.
 *
 * This one sits inside the shell, so a page that throws leaves the sidebar,
 * the mobile nav and the command palette alive and the user can navigate away.
 *
 * Clearing the error on navigation is what makes that recovery real: React
 * keeps a boundary's error state until it is told otherwise, so without this the
 * error screen would survive every navigation and the working sidebar would lead
 * nowhere. The routed content resets on the whole URL — path, query string and
 * hash — clearing the error exactly when the user asks for different content;
 * settings and skill pages switch tabs through the query string alone. A pinned
 * tab beside it does not change the URL, so it passes its own identity as
 * `boundaryKey`.
 *
 * This is a `resetKey`, not a React `key`, and the difference is load-bearing.
 * Keying the boundary recreates everything below it on every ordinary
 * navigation: this wraps the shell's `Outlet`, so a task switch would tear down
 * `AgentSessionProvider` and reopen its SSE session, when `AgentV2Page` keeps
 * that provider mounted across task switches on purpose and remounts only its
 * inner layout.
 */
export function RouteErrorBoundary({
  children,
  boundaryKey,
}: {
  children: React.ReactNode;
  /** Identity to reset on, for content whose URL does not change. */
  boundaryKey?: string;
}) {
  const location = useLocation();
  return (
    <ErrorBoundary
      resetKey={boundaryKey ?? `${location.pathname}${location.search}${location.hash}`}
      fallback={(error, reset, reference) => <RoutePageFallback error={error} reset={reset} reference={reference} />}
    >
      {children}
    </ErrorBoundary>
  );
}

/**
 * Fills the routed area rather than the viewport, so the surrounding shell
 * stays visible and usable. `reset` retries the same page in place. A user
 * reporting a broken page quotes the report's reference; the error text itself
 * is internal and is never shown.
 *
 * A page whose code failed to download cannot be retried in place: React keeps
 * the failed lazy import and throws it again. The boundary already reloads once
 * for that; when that reload is skipped (a second failure inside its cooldown,
 * or no session storage) a reload is still the only thing that can work.
 */
function RoutePageFallback({ error, reset, reference }: { error: Error; reset: () => void; reference: string | null }) {
  const needsReload = isRecoverableChunkLoadError(error);
  return (
    <div className="flex h-full min-h-0 flex-1 items-center justify-center p-8" role="alert">
      <div className="w-full max-w-md space-y-4 text-center">
        <h2 className="text-lg font-semibold text-foreground">This page didn't load</h2>
        <p className="text-sm text-muted-foreground">
          The rest of the app still works — use the sidebar to go somewhere else, or try again.
        </p>
        <CrashReference reference={reference} />
        {needsReload ? (
          <Button type="button" onClick={() => window.location.reload()}>
            Reload page
          </Button>
        ) : (
          <Button type="button" onClick={reset}>
            Try again
          </Button>
        )}
      </div>
    </div>
  );
}
