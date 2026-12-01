import { Component, type ReactNode } from "react";
import { captureReactError } from "../../lib/sentry";

export const CHUNK_RELOAD_STORAGE_KEY = "somic:recoverable-chunk-reload-at";
export const CHUNK_RELOAD_COOLDOWN_MS = 60_000;
/**
 * How long a requested reload has to replace the page. A page still here after this (a
 * leave-page prompt the user answered "Stay", for one) did not recover, so its error is reported.
 */
export const CHUNK_RELOAD_LANDING_GRACE_MS = 5_000;

type VitePreloadErrorEvent = Event & { payload?: unknown };

interface ErrorBoundaryProps {
  children: ReactNode;
  fallback?: (error: Error, reset: () => void, reference: string | null) => ReactNode;
  /**
   * Clears the caught error when this value changes, without recreating
   * `children`. A caller that keys the boundary instead gets the same recovery
   * and also tears down everything it wraps, including long-lived providers.
   */
  resetKey?: string;
}

interface ErrorBoundaryState {
  error: Error | null;
  /**
   * Sentry's id for the report this crash produced, shown to the user as their
   * support reference. Null when Sentry is off, so no fake reference is shown.
   */
  reference: string | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, reference: null };

  static getDerivedStateFromError(error: Error): Pick<ErrorBoundaryState, "error"> {
    return { error };
  }

  componentDidUpdate(previous: ErrorBoundaryProps, previousState: ErrorBoundaryState) {
    // React keeps a boundary's error until it is told otherwise, so without
    // this the error screen would survive every navigation and the still-working
    // sidebar would lead nowhere. Only an error that was already showing before
    // the key changed is cleared: navigating into a page that throws catches its
    // error in this same update, and resetting it would render the page and
    // report the crash a second time.
    if (previousState.error && this.state.error && previous.resetKey !== this.props.resetKey) {
      this.reset();
    }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    // Decide the reload first (#5308). A chunk that never arrived is healed by the one guarded
    // reload, so it is logged at info and not reported: logged as an error, Sentry's console
    // capture filed every self-healed Explore stall. A second failure inside the cooldown, or a
    // tab with no session storage, gets no reload — that user is stuck, so it is reported.
    if (recoverFromChunkRenderError(error)) {
      // The report lands up to the grace later. Show its reference only while this boundary still
      // shows that same crash: by then the user may have navigated on and hit a different error.
      reportIfChunkReloadDidNotLand(error, info, (reference) =>
        this.setState((state) => (state.error === error ? { reference } : null)),
      );
      return;
    }
    console.error("[somic] React error:", error, info.componentStack);
    this.setState({ reference: captureReactError(error, info) });
  }

  private reset = () => {
    this.setState({ error: null, reference: null });
  };

  render() {
    if (this.state.error) {
      if (this.props.fallback) {
        return this.props.fallback(this.state.error, this.reset, this.state.reference);
      }
      return <FullPageFallback reference={this.state.reference} />;
    }
    return this.props.children;
  }
}

export function isRecoverableChunkLoadError(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name}\n${error.message}\n${error.stack ?? ""}` : String(error ?? "");

  return (
    /failed to fetch dynamically imported module/i.test(text) ||
    /error loading dynamically imported module/i.test(text) ||
    /importing a module script failed/i.test(text) ||
    /failed to load module script/i.test(text) ||
    // A route's stylesheet is a chunk too: Vite rejects the import with this
    // when the old hashed `.css` is gone after a deploy.
    /unable to preload css/i.test(text) ||
    /loading chunk \d+ failed/i.test(text) ||
    /chunkloaderror/i.test(text)
  );
}

export function shouldAutoReloadForChunkError(
  error: unknown,
  storage: Storage | null = getChunkReloadStorage(),
  nowMs: number = Date.now(),
): boolean {
  if (!isRecoverableChunkLoadError(error) || !storage) return false;

  try {
    const previousReloadAtRaw = storage.getItem(CHUNK_RELOAD_STORAGE_KEY);
    if (previousReloadAtRaw) {
      const previousReloadAt = Number(previousReloadAtRaw);
      if (Number.isFinite(previousReloadAt) && nowMs - previousReloadAt < CHUNK_RELOAD_COOLDOWN_MS) {
        return false;
      }
    }
    storage.setItem(CHUNK_RELOAD_STORAGE_KEY, String(nowMs));
  } catch {
    // Storage that refuses the cooldown write (full, or blocked) cannot guard a reload. No reload,
    // so the caller reports the crash as usual instead of throwing before it is logged.
    return false;
  }
  return true;
}

let chunkReloadPending = false;

// Errors whose guarded reload already started. React hands the same caught error to the root's
// `onCaughtError` and then to the boundary, so both must reach the same answer without spending
// the cooldown twice.
const recoveringErrors = new WeakSet<object>();

/**
 * Starts the one guarded reload for a recoverable chunk failure, once per error, and says whether
 * it did. True means the failure is being healed: log it at info, do not report it. False means
 * no reload will happen (not a chunk failure, a second one inside the cooldown, or no session
 * storage), so the caller reports it as today.
 */
export function recoverFromChunkRenderError(
  error: unknown,
  storage: Storage | null = getChunkReloadStorage(),
  reload: () => void = () => window.location.reload(),
): boolean {
  const key = typeof error === "object" && error !== null ? error : null;
  if (key && recoveringErrors.has(key)) return true;
  if (!shouldAutoReloadForChunkError(error, storage)) return false;
  if (key) recoveringErrors.add(key);
  console.info(
    "[somic] Recovering from stale chunk by reloading the app shell:",
    error instanceof Error ? error.message : String(error),
  );
  reloadForFreshChunks(reload);
  return true;
}

const landingChecks = new WeakSet<object>();

/**
 * Bounds the silence `recoverFromChunkRenderError` buys: a reload that has not replaced the page
 * within `CHUNK_RELOAD_LANDING_GRACE_MS` (no `pagehide`) did not heal anything — the user may
 * have cancelled it at a leave-page prompt — so the error is reported once, tagged
 * `chunk_reload: did_not_land`, and no longer suppressed. A reload that lands reports nothing.
 */
export function reportIfChunkReloadDidNotLand(
  error: Error,
  info: React.ErrorInfo,
  onReported: (reference: string | null) => void = () => {},
): void {
  if (landingChecks.has(error)) return;
  landingChecks.add(error);
  let landed = false;
  const onPageHide = () => {
    landed = true;
  };
  window.addEventListener("pagehide", onPageHide, { once: true });
  setTimeout(() => {
    window.removeEventListener("pagehide", onPageHide);
    if (landed) return;
    recoveringErrors.delete(error);
    // Report first, then log. Sentry's console capture files a `console.error` of an Error itself
    // and marks it captured, so logging first would send an untagged event and drop this tagged
    // one — and the reference shown would name an event that was never sent.
    const reference = captureReactError(error, info, { chunk_reload: "did_not_land" });
    console.error("[somic] React error (the automatic reload did not land):", error, info.componentStack);
    onReported(reference);
  }, CHUNK_RELOAD_LANDING_GRACE_MS);
}

/**
 * The root's `onCaughtError`. React calls it before the boundary's `componentDidCatch`, and its
 * default is `console.error(error)` — which Sentry's console capture turns into an Issue on its
 * own. So the reload is decided here first; everything else is logged exactly as React would.
 */
export function logCaughtRenderError(error: unknown): void {
  if (recoverFromChunkRenderError(error)) return;
  console.error(error);
}

/**
 * True once this page has started reloading itself to fetch fresh chunks: the
 * document is about to be replaced. A lazy page reads it to keep waiting rather
 * than render a crash for an import the reload already answers.
 */
export function isChunkReloadPending(): boolean {
  return chunkReloadPending;
}

/**
 * The page is still on screen long after it asked to reload — the user chose
 * "Stay" on a leave-page prompt, for one. Failed loads surface normally again.
 */
export function chunkReloadDidNotLand(): void {
  chunkReloadPending = false;
}

function reloadForFreshChunks(reload: () => void) {
  chunkReloadPending = true;
  reload();
}

/**
 * Vite dispatches this before it rethrows a failed lazy-route import. Recover
 * here, before React reports the rejected import to Sentry, so a stale mobile
 * tab gets the current app shell instead of a visible crash.
 *
 * Cancelling the event makes Vite's preload helper swallow the failure and
 * resolve that import to `undefined` (vite 7 `handlePreloadError`). Every lazy
 * page maps `m.SomePage`, which then throws a TypeError before the reload
 * lands, so the reload is marked pending for `loadPageModule` to hold the page.
 */
export function recoverFromVitePreloadError(
  event: VitePreloadErrorEvent,
  storage: Storage | null = getChunkReloadStorage(),
  reload: () => void = () => window.location.reload(),
): boolean {
  if (!shouldAutoReloadForChunkError(event.payload, storage)) return false;

  event.preventDefault();
  reloadForFreshChunks(reload);
  return true;
}

function getChunkReloadStorage(): Storage | null {
  if (typeof window === "undefined") return null;

  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * The production crash screen: `main.tsx` mounts `ErrorBoundary` without a
 * `fallback`, so every unhandled render error lands here. It shows a sentence
 * and the report's reference, never `error.message` or `error.stack` — in a
 * production bundle those are minified frames and internal module paths that
 * mean nothing to the user and describe our build to anyone.
 */
function FullPageFallback({ reference }: { reference: string | null }) {
  return (
    <div className="min-h-dvh bg-background flex items-center justify-center p-8">
      <div className="max-w-lg w-full text-center space-y-4">
        <h1 className="text-xl font-semibold text-foreground">Something went wrong</h1>
        <p className="text-sm text-muted-foreground">
          The app hit an unexpected error. Reloading usually fixes it — we've been notified either way.
        </p>
        <CrashReference reference={reference} />
        <button
          onClick={() => window.location.reload()}
          className="px-4 py-2 bg-foreground text-white rounded-lg text-sm font-medium hover:opacity-90 transition-opacity cursor-pointer"
        >
          Reload page
        </button>
      </div>
    </div>
  );
}

/**
 * The report id a user can quote to support, in place of the error text.
 * Renders nothing when there is no report, rather than an id that finds nothing.
 */
export function CrashReference({ reference }: { reference: string | null }) {
  if (!reference) return null;
  return (
    <p className="text-xs text-muted-foreground">
      If you contact support, share this reference:{" "}
      <code className="font-mono text-foreground bg-muted border border-border rounded px-1.5 py-0.5">{reference}</code>
    </p>
  );
}
