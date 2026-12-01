import { describe, expect, test } from "bun:test";

import { createSafeAreaInsetsStore, readSafeAreaInsets, withSafeAreaInsets } from "../safe-area-collision-padding";

const NONE = { top: 0, right: 0, bottom: 0, left: 0 };
// A Pro Max held sideways: the Dynamic Island on one side, the home indicator below.
const LANDSCAPE = { top: 0, right: 62, bottom: 21, left: 62 };

describe("withSafeAreaInsets", () => {
  test("hands the caller's padding back untouched where there are no insets (desktop, iPad)", () => {
    expect(withSafeAreaInsets(undefined, NONE)).toBe(0);
    expect(withSafeAreaInsets(12, NONE)).toBe(12);
    const padding = { top: 8 };
    expect(withSafeAreaInsets(padding, NONE)).toBe(padding);
  });

  test("adds each inset to Radix's default of no padding", () => {
    expect(withSafeAreaInsets(undefined, LANDSCAPE)).toEqual({ top: 0, right: 62, bottom: 21, left: 62 });
  });

  test("keeps a caller's own padding on top of the inset, for one number or some sides", () => {
    expect(withSafeAreaInsets(12, LANDSCAPE)).toEqual({ top: 12, right: 74, bottom: 33, left: 74 });
    expect(withSafeAreaInsets({ bottom: 80 }, { top: 62, right: 0, bottom: 34, left: 0 })).toEqual({
      top: 62,
      right: 0,
      bottom: 114,
      left: 0,
    });
  });
});

describe("readSafeAreaInsets", () => {
  test("reads no insets where there is no document to measure (server render, tests)", () => {
    expect(readSafeAreaInsets()).toEqual(NONE);
  });
});

/**
 * A stand-in for `window`'s two events. Other suites in this folder swap the
 * global `Event`/`EventTarget` for a DOM shim, so the test does not lean on them.
 */
function fakeWindow() {
  const handlers = new Map<string, Set<() => void>>();
  return {
    addEventListener(type: string, handler: () => void) {
      if (!handlers.has(type)) handlers.set(type, new Set());
      handlers.get(type)?.add(handler);
    },
    removeEventListener(type: string, handler: () => void) {
      handlers.get(type)?.delete(handler);
    },
    fire(type: string) {
      for (const handler of handlers.get(type) ?? []) handler();
    },
  };
}

describe("createSafeAreaInsetsStore", () => {
  const PORTRAIT = { top: 62, right: 0, bottom: 34, left: 0 };

  test("re-measures after a rotation, so a menu mounted upright and opened sideways clears the island", () => {
    let screen = PORTRAIT;
    const window = fakeWindow();
    const store = createSafeAreaInsetsStore(() => screen, window);
    let wakes = 0;
    const unsubscribe = store.subscribe(() => {
      wakes += 1;
    });
    expect(store.getSnapshot()).toEqual(PORTRAIT);

    screen = LANDSCAPE;
    window.fire("orientationchange");
    expect(store.getSnapshot()).toEqual(LANDSCAPE);
    expect(wakes).toBe(1);

    screen = PORTRAIT;
    window.fire("resize");
    expect(store.getSnapshot()).toEqual(PORTRAIT);
    expect(wakes).toBe(2);
    unsubscribe();
  });

  test("keeps the same snapshot and wakes nobody when a resize leaves the insets as they were", () => {
    const window = fakeWindow();
    const store = createSafeAreaInsetsStore(() => ({ ...PORTRAIT }), window);
    let wakes = 0;
    const unsubscribe = store.subscribe(() => {
      wakes += 1;
    });
    const before = store.getSnapshot();
    window.fire("resize");
    expect(store.getSnapshot()).toBe(before);
    expect(wakes).toBe(0);
    unsubscribe();
  });

  test("measures once for every menu, not once per menu", () => {
    let reads = 0;
    const store = createSafeAreaInsetsStore(() => {
      reads += 1;
      return NONE;
    }, fakeWindow());
    const stops = [store.subscribe(() => {}), store.subscribe(() => {}), store.subscribe(() => {})];
    for (let i = 0; i < 3; i += 1) store.getSnapshot();
    expect(reads).toBe(1);
    for (const stop of stops) stop();
  });
});
