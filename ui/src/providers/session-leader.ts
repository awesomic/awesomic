/**
 * The live session state one chat page shares with its own view tabs.
 *
 * Desktop tabs can show a chat and one of its views (Preview, Files, ...) side
 * by side: two pages of the same task. Exactly one of them subscribes to the
 * session stream — the chat — and publishes what its provider knows here; the
 * view tab's provider follows it instead of opening a second stream, so every
 * event is applied once and its side effects (completion chime, haptics,
 * toasts, streamed text) happen once. When the chat leaves the screen the view
 * tab stops following and streams on its own.
 *
 * Keyed by task id. The last page to publish owns the key; only the owner can
 * withdraw it.
 */

import { useCallback, useSyncExternalStore } from "react";

interface Published {
  owner: symbol;
  value: unknown;
}

const published = new Map<string, Published>();
const listeners = new Map<string, Set<() => void>>();

function notify(key: string): void {
  for (const listener of listeners.get(key) ?? []) listener();
}

export function publishSessionLeader<T>(key: string, owner: symbol, value: T): void {
  const current = published.get(key);
  if (current?.owner === owner && current.value === value) return;
  published.set(key, { owner, value });
  notify(key);
}

export function withdrawSessionLeader(key: string, owner: symbol): void {
  if (published.get(key)?.owner !== owner) return;
  published.delete(key);
  notify(key);
}

export function readSessionLeader<T>(key: string): T | null {
  return (published.get(key)?.value as T | undefined) ?? null;
}

/** What the page leading `key` publishes, or null while none does (or `key` is null). */
export function useSessionLeader<T>(key: string | null): T | null {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (key === null) return () => {};
      let set = listeners.get(key);
      if (!set) {
        set = new Set();
        listeners.set(key, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(key);
      };
    },
    [key],
  );
  const read = useCallback(() => (key === null ? null : readSessionLeader<T>(key)), [key]);
  return useSyncExternalStore(subscribe, read, read);
}

/** Test-only: forget every published leader. */
export function __resetSessionLeadersForTest(): void {
  published.clear();
}
