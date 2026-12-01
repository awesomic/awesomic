import { lazy } from "react";
import { chunkReloadDidNotLand, isChunkReloadPending } from "@/components/shell/ErrorBoundary";

/**
 * How long a route chunk may take while the app is on screen before the load
 * counts as stalled. Time spent in the background does not count: iOS suspends
 * a home-screen app mid-request, and a fetch that resumes and lands is fine.
 */
export const LAZY_PAGE_TIMEOUT_MS = 30_000;

/** The app's stale-chunk reload, as a lazy load sees it. */
interface ChunkReload {
  /** The page has asked to reload and is about to be replaced. */
  pending(): boolean;
  /** The page outlived its reload; stop holding failed loads. */
  didNotLand(): void;
}

const APP_CHUNK_RELOAD: ChunkReload = { pending: isChunkReloadPending, didNotLand: chunkReloadDidNotLand };

/**
 * Loads a route chunk with a deadline measured in visible time.
 *
 * The producer that fails is the chunk fetch itself: after iOS resumes a
 * home-screen app, a fetch it suspended can never settle. React keeps a pending
 * lazy route open as long as its promise does, so the screen stayed on a
 * spinner with nothing responding. Past the deadline the load rejects with the
 * browser's own chunk-failure wording, which the app error boundary already
 * recognizes and recovers by reloading the shell. There is no retry: browsers
 * cache a failed module import for its URL, so importing it again in place
 * fails the same way — the reload is what fetches it fresh.
 *
 * Once the app has started that reload, a failed load is held: the document
 * is being replaced, and the failure is often only the side effect of the
 * recovery itself (a cancelled `vite:preloadError` resolves the import to
 * `undefined`, so `m.SomePage` throws). The deadline stays armed: if the page
 * is still on screen when it fires, the reload did not land: the load rejects as
 * a chunk failure carrying the held error as its cause, and failed loads stop
 * being held.
 */
export function loadPageModule<T>(
  load: () => Promise<T>,
  timeoutMs: number = LAZY_PAGE_TIMEOUT_MS,
  reload: ChunkReload = APP_CHUNK_RELOAD,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let remaining = timeoutMs;
    let startedAt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let held: { error: unknown } | undefined;
    const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
    const stall = () => {
      cleanup();
      if (held) {
        // Still a chunk failure — only a fresh document fetches the new code, so
        // the boundary must offer a reload — with the real error kept as cause.
        reload.didNotLand();
        reject(
          new Error("Failed to fetch dynamically imported module: the reload did not land", { cause: held.error }),
        );
        return;
      }
      reject(new Error(`Failed to fetch dynamically imported module: no response after ${timeoutMs}ms on screen`));
    };
    const arm = () => {
      startedAt = Date.now();
      timer = setTimeout(stall, remaining);
    };
    const onVisibility = () => {
      if (hidden()) {
        if (timer === undefined) return;
        clearTimeout(timer);
        timer = undefined;
        remaining = Math.max(0, remaining - (Date.now() - startedAt));
      } else if (timer === undefined) {
        arm();
      }
    };
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    if (!hidden()) arm();
    load().then(
      (module) => {
        cleanup();
        resolve(module);
      },
      (error: unknown) => {
        if (reload.pending()) {
          held = { error };
          return;
        }
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * `React.lazy` for a route page or any lazily loaded component, with the chunk
 * load bounded by `loadPageModule`. Use it for every lazy import: a plain
 * `lazy()` crashes on the `undefined` module a stale-chunk reload leaves behind.
 */
export const lazyPage: typeof lazy = (load) => lazy(() => loadPageModule(load));
