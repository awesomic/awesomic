/**
 * The Files view default is decided once, at store creation, from the viewport —
 * so each case needs a fresh process with its own `window` before the first
 * import. Spawned per case by `files-view-store.test.ts` with FILES_VIEW_CASE.
 */

import { describe, expect, test } from "bun:test";
import { MOBILE_VIEWPORT_QUERY } from "../../components/project/recents-mobile/use-mobile-viewport";
import { STORAGE_KEYS } from "../../lib/storage-keys";

type ViewCase = "mobile" | "desktop" | "ssr" | "persisted-wins";

function installWindow(mobile: boolean, seededView?: string) {
  const backing = new Map<string, string>();
  if (seededView) {
    backing.set(STORAGE_KEYS.filesViewMode, JSON.stringify({ state: { view: seededView }, version: 0 }));
  }
  const localStorage = {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => {
      backing.set(key, value);
    },
    removeItem: (key: string) => {
      backing.delete(key);
    },
  };
  (globalThis as { window?: unknown }).window = {
    matchMedia: (query: string) => ({
      matches: mobile && query === MOBILE_VIEWPORT_QUERY,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    localStorage,
  };
  // `localStateStorage` reads `globalThis.localStorage`, not `window.localStorage`.
  (globalThis as { localStorage?: unknown }).localStorage = localStorage;
}

const viewCase = (process.env.FILES_VIEW_CASE ?? "ssr") as ViewCase;

describe(`files view default (${viewCase})`, () => {
  test("resolves the expected view", async () => {
    let expected: string;
    switch (viewCase) {
      case "mobile":
        installWindow(true);
        expected = "list";
        break;
      case "desktop":
        installWindow(false);
        expected = "grid";
        break;
      case "ssr":
        // No window at all: the default must fall back to the canvas.
        expected = "grid";
        break;
      case "persisted-wins":
        // A phone viewport, but the user already chose the grid: persist wins.
        installWindow(true, "grid");
        expected = "grid";
        break;
      default:
        throw new Error(`Unknown FILES_VIEW_CASE: ${viewCase}`);
    }

    const { useFilesViewStore } = await import("../../stores/files-view-store");
    expect(useFilesViewStore.getState().view).toBe(expected);
  });
});
