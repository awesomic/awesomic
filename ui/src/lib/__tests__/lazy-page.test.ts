/**
 * A route chunk that never answers — a fetch iOS froze while the home-screen app
 * was suspended — used to leave the route pending forever: a spinner and nothing
 * responding. The loader bounds that wait in on-screen time and turns a stall into
 * the chunk error the error boundary already recovers by reloading.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { isRecoverableChunkLoadError } from "@/components/shell/ErrorBoundary";
import { loadPageModule } from "../lazy-page";

const page = { default: () => null };
const notReloading = { pending: () => false, didNotLand: () => {} };

type Listener = () => void;
const originalDocument = globalThis.document;

function fakeDocument(initial: "visible" | "hidden") {
  const listeners = new Set<Listener>();
  const doc = {
    visibilityState: initial,
    addEventListener: (_: string, listener: Listener) => listeners.add(listener),
    removeEventListener: (_: string, listener: Listener) => listeners.delete(listener),
  };
  (globalThis as { document?: unknown }).document = doc;
  return {
    listeners,
    set(state: "visible" | "hidden") {
      doc.visibilityState = state;
      for (const listener of [...listeners]) listener();
    },
  };
}

const settle = <T>(promise: Promise<T>) =>
  promise.then(
    (value) => ({ value, error: null as unknown }),
    (error: unknown) => ({ value: null, error }),
  );

afterEach(() => {
  (globalThis as { document?: unknown }).document = originalDocument;
});

describe("loadPageModule", () => {
  test("resolves with the module when the chunk loads, and stops listening", async () => {
    const doc = fakeDocument("visible");
    const loaded = await loadPageModule(async () => page, 50, notReloading);
    expect(loaded).toBe(page);
    expect(doc.listeners.size).toBe(0);
  });

  test("a failed chunk fetch surfaces its own error without retrying in place", async () => {
    fakeDocument("visible");
    let loads = 0;
    const failure = new TypeError("Importing a module script failed.");
    const result = await settle(
      loadPageModule(
        async () => {
          loads += 1;
          throw failure;
        },
        50,
        notReloading,
      ),
    );
    expect(result.error).toBe(failure);
    expect(loads).toBe(1);
  });

  test("a chunk that never answers on screen rejects with an error the boundary recovers from", async () => {
    const doc = fakeDocument("visible");
    const result = await settle(loadPageModule(() => new Promise<typeof page>(() => {}), 5, notReloading));
    expect(result.error).toBeInstanceOf(Error);
    expect(isRecoverableChunkLoadError(result.error)).toBe(true);
    expect(doc.listeners.size).toBe(0);
  });

  test("time in the background does not count toward the deadline", async () => {
    const doc = fakeDocument("hidden");
    let resolveLoad: (value: typeof page) => void = () => {};
    const attempt = settle(
      loadPageModule(() => new Promise<typeof page>((resolve) => (resolveLoad = resolve)), 20, notReloading),
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    resolveLoad(page);
    const result = await attempt;
    expect(result.value).toBe(page);
    expect(doc.listeners.size).toBe(0);
  });

  test("the deadline starts once the app is back on screen", async () => {
    const doc = fakeDocument("hidden");
    const attempt = settle(loadPageModule(() => new Promise<typeof page>(() => {}), 10, notReloading));
    await new Promise((resolve) => setTimeout(resolve, 30));
    doc.set("visible");
    const result = await attempt;
    expect(isRecoverableChunkLoadError(result.error)).toBe(true);
  });

  test("while the app reloads for fresh chunks, a failed load keeps the page pending instead of crashing it", async () => {
    // Vite resolves an import whose `vite:preloadError` the app cancelled to
    // `undefined`, so the page's `m.RecentsPage` throws a TypeError before the
    // reload lands. That error must not reach the error boundary.
    fakeDocument("visible");
    const reloading = { pending: () => true, didNotLand: () => {} };
    const attempt = settle(
      loadPageModule(
        () =>
          Promise.resolve(undefined as unknown as { RecentsPage: unknown }).then((m) => ({ default: m.RecentsPage })),
        1_000,
        reloading,
      ),
    );
    const outcome = await Promise.race([attempt, new Promise((resolve) => setTimeout(() => resolve("pending"), 30))]);
    expect(outcome).toBe("pending");
  });

  test("if the reload never lands, the deadline rejects as a chunk failure carrying the held error and stops holding", async () => {
    const doc = fakeDocument("visible");
    const failure = new TypeError("Cannot read properties of undefined (reading 'RecentsPage')");
    let missed = 0;
    const reloading = { pending: () => true, didNotLand: () => missed++ };
    const result = await settle(loadPageModule(() => Promise.reject(failure), 10, reloading));
    // A chunk failure, so the page offers "Reload page" rather than a retry
    // that React.lazy would answer with the same cached rejection.
    expect(isRecoverableChunkLoadError(result.error)).toBe(true);
    expect((result.error as Error).cause).toBe(failure);
    expect(missed).toBe(1);
    expect(doc.listeners.size).toBe(0);
  });
});
