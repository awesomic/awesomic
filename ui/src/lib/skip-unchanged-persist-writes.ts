import type { PersistStorage, StorageValue } from "zustand/middleware";

/**
 * Wraps a zustand persist storage so a write whose persisted fields are the
 * very same values as the last write is skipped.
 *
 * `persist` serializes and writes the whole partialized state on every `set`,
 * including sets that only touch fields `partialize` drops (a loading flag, an
 * in-flight map). For a list cache that is a full JSON encode plus a synchronous
 * `localStorage` write per unrelated update. Comparing the partialized fields by
 * reference is enough because store updates are immutable: an unchanged field
 * keeps its object.
 *
 * Writes are never deferred, so nothing can land after a sign-out clears the
 * cache. `removeItem` forgets the last write, so the next one always lands.
 */
export function skipUnchangedPersistWrites<S>(inner: PersistStorage<S> | undefined): PersistStorage<S> | undefined {
  if (!inner) return undefined;
  let last: { name: string; value: StorageValue<S> } | null = null;
  return {
    getItem: (name) => inner.getItem(name),
    setItem: (name, value) => {
      if (last && last.name === name && sameStorageValue(last.value, value)) return;
      last = { name, value };
      return inner.setItem(name, value);
    },
    removeItem: (name) => {
      if (last?.name === name) last = null;
      return inner.removeItem(name);
    },
  };
}

function sameStorageValue<S>(a: StorageValue<S>, b: StorageValue<S>): boolean {
  if (a.version !== b.version) return false;
  const left = a.state as Record<string, unknown>;
  const right = b.state as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (!Object.is(left[key], right[key])) return false;
  }
  return true;
}
