/**
 * In-memory `Storage` polyfill for Bun tests (Bun has no DOM-level localStorage
 * or sessionStorage). Implements the full `Storage` interface so zustand's
 * `persist(...)` middleware and modules that read at import-time work unchanged.
 *
 * Consumers: auth-store, chat-store, preview-store, api/client tests. Install
 * via `installStoragePolyfills()` BEFORE the first dynamic `import(...)` of the
 * module under test, otherwise any module-level `localStorage.getItem(...)` (as
 * in auth-store line 21) will throw ReferenceError.
 */

export function makeStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (k: string) => (data.has(k) ? (data.get(k) ?? null) : null),
    setItem: (k: string, v: string) => {
      data.set(k, String(v));
    },
    removeItem: (k: string) => {
      data.delete(k);
    },
    key: (i: number) => Array.from(data.keys())[i] ?? null,
  } as Storage;
}

export interface InstalledStorages {
  localStorage: Storage;
  sessionStorage: Storage;
}

/**
 * Installs fresh in-memory Storage polyfills on globalThis, replacing any
 * previous polyfill from another test file in the same Bun run. Overwriting
 * matters because some earlier tests (e.g. `api/__tests__/agent.test.ts`)
 * install a read-only no-op stub on `globalThis.localStorage` — reusing that
 * stub would silently drop every `setItem()` the consumer performs.
 */
export function installStoragePolyfills(): InstalledStorages {
  const g = globalThis as unknown as { localStorage: Storage; sessionStorage: Storage };
  g.localStorage = makeStorage();
  g.sessionStorage = makeStorage();
  return { localStorage: g.localStorage, sessionStorage: g.sessionStorage };
}
