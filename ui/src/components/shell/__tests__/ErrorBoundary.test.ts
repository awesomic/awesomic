import { describe, expect, it } from "bun:test";
import { makeStorage } from "../../../test-utils/storage-polyfill";
import {
  CHUNK_RELOAD_COOLDOWN_MS,
  CHUNK_RELOAD_STORAGE_KEY,
  chunkReloadDidNotLand,
  isChunkReloadPending,
  isRecoverableChunkLoadError,
  recoverFromVitePreloadError,
  shouldAutoReloadForChunkError,
} from "../ErrorBoundary";

describe("isRecoverableChunkLoadError", () => {
  it("detects Vite dynamic import failures", () => {
    expect(
      isRecoverableChunkLoadError(
        new TypeError(
          "Failed to fetch dynamically imported module: https://studio.example.test/assets/ProjectsPage-_0yF2fpc.js",
        ),
      ),
    ).toBe(true);
  });

  it("detects a route stylesheet that is gone after a deploy", () => {
    // Vite's own wording, as a real iOS user hit it on /explore.
    expect(isRecoverableChunkLoadError(new Error("Unable to preload CSS for /assets/NewTaskPage-DayJT5Y-.css"))).toBe(
      true,
    );
  });

  it("keeps the lazy page's stall wording recoverable", () => {
    // `loadPageModule` gives up with this after 30 s on screen; the boundary's reload and the
    // "stay reported" rule in sentry.test.ts both key on it (#5308).
    expect(
      isRecoverableChunkLoadError(
        new Error("Failed to fetch dynamically imported module: no response after 30000ms on screen"),
      ),
    ).toBe(true);
  });

  it("does not treat ordinary render errors as reloadable", () => {
    expect(isRecoverableChunkLoadError(new Error("Cannot read properties of undefined"))).toBe(false);
  });
});

describe("shouldAutoReloadForChunkError", () => {
  it("records one reload attempt for a chunk miss", () => {
    const storage = makeStorage();
    const shouldReload = shouldAutoReloadForChunkError(
      new TypeError("Failed to fetch dynamically imported module: /assets/ProjectsPage-old.js"),
      storage,
      1_000,
    );

    expect(shouldReload).toBe(true);
    expect(storage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe("1000");
  });

  it("blocks another reload inside the cooldown window", () => {
    const storage = makeStorage();
    storage.setItem(CHUNK_RELOAD_STORAGE_KEY, "1000");

    expect(
      shouldAutoReloadForChunkError(
        new TypeError("Failed to fetch dynamically imported module: /assets/ProjectsPage-old.js"),
        storage,
        1_000 + CHUNK_RELOAD_COOLDOWN_MS - 1,
      ),
    ).toBe(false);
  });
});

describe("recoverFromVitePreloadError", () => {
  it("prevents Vite from surfacing a stale Safari module import and reloads once", () => {
    chunkReloadDidNotLand();
    const storage = makeStorage();
    const event = new Event("vite:preloadError", { cancelable: true }) as Event & { payload: unknown };
    event.payload = new TypeError("Importing a module script failed.");
    let reloads = 0;

    expect(recoverFromVitePreloadError(event, storage, () => reloads++)).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(reloads).toBe(1);
    // Cancelling the event makes Vite resolve the import to `undefined`; lazy
    // pages read this to wait for the reload instead of crashing on it.
    expect(isChunkReloadPending()).toBe(true);
    chunkReloadDidNotLand();
    expect(isChunkReloadPending()).toBe(false);
    expect(storage.getItem(CHUNK_RELOAD_STORAGE_KEY)).not.toBeNull();
  });

  it("reloads for a stale route stylesheet instead of letting the import crash the page", () => {
    chunkReloadDidNotLand();
    const event = new Event("vite:preloadError", { cancelable: true }) as Event & { payload: unknown };
    event.payload = new Error("Unable to preload CSS for /assets/NewTaskPage-DayJT5Y-.css");
    let reloads = 0;

    expect(recoverFromVitePreloadError(event, makeStorage(), () => reloads++)).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(reloads).toBe(1);
    expect(isChunkReloadPending()).toBe(true);
    chunkReloadDidNotLand();
  });

  it("leaves non-recoverable Vite preload errors for the normal error path", () => {
    const event = new Event("vite:preloadError", { cancelable: true }) as Event & { payload: unknown };
    event.payload = new Error("ordinary render error");
    let reloads = 0;

    expect(recoverFromVitePreloadError(event, makeStorage(), () => reloads++)).toBe(false);
    expect(event.defaultPrevented).toBe(false);
    expect(reloads).toBe(0);
  });
});
