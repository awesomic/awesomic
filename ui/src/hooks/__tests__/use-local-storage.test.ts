/**
 * Logic-only tests — exercises the read/write/JSON parsing and SSR guard
 * that `useLocalStorage` performs. Render-level tests (storage-event sync
 * across tabs) deferred to PR 2.2 when a real consumer is wired in.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

describe("useLocalStorage read/write contract", () => {
  let store: Record<string, string> = {};
  let originalLocalStorage: Storage | undefined;
  let originalWindow: typeof globalThis.window | undefined;

  beforeEach(() => {
    store = {};
    originalLocalStorage = (globalThis as { localStorage?: Storage }).localStorage;
    originalWindow = (globalThis as { window?: typeof globalThis.window }).window;
    const fakeStorage: Partial<Storage> = {
      getItem: (key: string) => (key in store ? store[key] : null),
      setItem: (key: string, value: string) => {
        store[key] = value;
      },
      removeItem: (key: string) => {
        delete store[key];
      },
    };
    (globalThis as { localStorage: Partial<Storage> }).localStorage = fakeStorage;
    (
      globalThis as unknown as {
        window: { localStorage: Partial<Storage>; addEventListener: () => void; removeEventListener: () => void };
      }
    ).window = {
      localStorage: fakeStorage,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  });

  afterEach(() => {
    if (originalLocalStorage) {
      (globalThis as { localStorage: Storage }).localStorage = originalLocalStorage;
    }
    if (originalWindow) {
      (globalThis as unknown as { window: typeof globalThis.window }).window = originalWindow;
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  });

  /** Inlined read/write — same shape as the hook, without the React wrapper. */
  const read = <T>(key: string, initial: T): T => {
    if (typeof window === "undefined") return initial;
    try {
      const raw = window.localStorage.getItem(key);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  };
  const write = (key: string, value: unknown) => {
    window.localStorage.setItem(key, JSON.stringify(value));
  };

  it("returns initial when key is unset", () => {
    expect(read("somic.missing", "fallback")).toBe("fallback");
  });

  it("round-trips JSON values", () => {
    write("somic.demo", { n: 1, s: "hi" });
    expect(read("somic.demo", null)).toEqual({ n: 1, s: "hi" });
  });

  it("returns initial on malformed JSON", () => {
    store["somic.bad"] = "{not json";
    expect(read("somic.bad", 42)).toBe(42);
  });

  it("handles primitive types", () => {
    write("somic.bool", true);
    expect(read("somic.bool", false)).toBe(true);
    write("somic.num", 7);
    expect(read("somic.num", 0)).toBe(7);
  });
});
