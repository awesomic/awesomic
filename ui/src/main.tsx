import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { toast } from "sonner";
import App from "./App";
import { AppUpdateMonitor } from "./components/shell/AppUpdateMonitor";
import { ErrorBoundary, logCaughtRenderError, recoverFromVitePreloadError } from "./components/shell/ErrorBoundary";
import { Toaster } from "./components/ui/sonner";
import { TooltipProvider } from "./components/ui/tooltip";
import "./index.css";
import "./fonts.css";
import { installDesktopExternalLinkHandler } from "./lib/desktop-external-links";
import { stashEmailConfirmationTokenFromLocation } from "./lib/email-confirm-token";
import { GoogleAnalyticsPageViews } from "./lib/google-analytics";
import { installHaptics } from "./lib/haptics";
import { captureMarketingVisitorFromLocation } from "./lib/mkt-visitor";
import { installPromiseWithResolvers } from "./lib/promise-with-resolvers";
import { stashQrFragmentFromLocation } from "./lib/qr-login-fragment";
import { initSentry } from "./lib/sentry";
import { installTabHealthSampler } from "./lib/tab-health";

// Before anything else, including the lazily imported video editor: the
// vendored Editor Starter calls `Promise.withResolvers` while opening its
// IndexedDB cache, and Safari only shipped it in 17.4.
installPromiseWithResolvers(Promise);

// A QR sign-in link carries a one-time code in its fragment. Move it into memory
// and off the address before Sentry (or anything else) can record the URL.
stashQrFragmentFromLocation(window.location, window.history);
// The Facebook mailbox link carries a bearer in its query. Keep it only in
// module memory before Sentry or React can observe the address.
stashEmailConfirmationTokenFromLocation(window.location, window.history);
// A marketing link's `?mkt_vid=` visitor id, kept in Studio's own cookie and taken off the address,
// and a campaign landing's UTMs, click ids and referrer, posted as one Marketplace touchpoint: both
// read before the signed-out redirect to /login can drop the query.
captureMarketingVisitorFromLocation(window.location, window.history);
initSentry();
// Heap, DOM size and idle long tasks per app, once a minute: the field view of a heavy tab.
installTabHealthSampler();
// Phone-only: one delegated tap listener plays the right haptic per control.
installHaptics();
installDesktopExternalLinkHandler(document, window, () => toast.error("Couldn't open link in your browser"));

// Vite emits this before a rejected lazy import reaches React's error
// boundary. It is the earliest safe recovery point for stale hashed chunks
// after a deploy, including Safari's "Importing a module script failed".
window.addEventListener("vite:preloadError", recoverFromVitePreloadError);

// The app's one query cache. An answer asked once is shown once: no retries, no refetch on focus.
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });

// React logs every caught error with console.error by default, which Sentry's console capture
// files; a chunk stall the guarded reload heals is logged at info instead (#5308).
createRoot(document.getElementById("root")!, { onCaughtError: logCaughtRenderError }).render(
  <StrictMode>
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider delayDuration={300}>
          <BrowserRouter>
            <GoogleAnalyticsPageViews />
            <div className="style-mira">
              <App />
            </div>
          </BrowserRouter>
        </TooltipProvider>
      </QueryClientProvider>
    </ErrorBoundary>
    <Toaster position="top-right" richColors closeButton />
    <AppUpdateMonitor currentBuildId={import.meta.env.VITE_APP_BUILD_ID} />
  </StrictMode>,
);
