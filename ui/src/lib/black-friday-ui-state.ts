import { useCallback, useSyncExternalStore } from "react";
import { STORAGE_KEYS } from "./storage-keys";

/**
 * Two small per-person choices around the Black Friday offer, kept in this browser: the banner was closed, and the
 * page was opened once (so the rail's attention dot goes quiet). One store feeds the banner, the rail and the page,
 * so closing or visiting in one place updates the others at once.
 */

type Flag = "banner" | "pageSeen";
const PREFIX: Record<Flag, string> = {
  banner: STORAGE_KEYS.blackFridayBannerDismissed,
  pageSeen: STORAGE_KEYS.blackFridayPageSeen,
};

const listeners = new Set<() => void>();
/** Where storage is unavailable (private mode, quota), the choice still holds until the tab closes. */
const memory = new Set<string>();

/** Whether a storage key belongs to one of the two flags, for any person. */
export const isBlackFridayKey = (key: string): boolean =>
  Object.values(PREFIX).some((prefix) => key.startsWith(`${prefix}:`));

const keyFor = (flag: Flag, userId: string): string => `${PREFIX[flag]}:${userId}`;

export function readBlackFridayFlag(flag: Flag, userId: string | null): boolean {
  if (userId === null) return false;
  const key = keyFor(flag, userId);
  if (memory.has(key)) return true;
  try {
    return globalThis.localStorage?.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function setBlackFridayFlag(flag: Flag, userId: string | null): void {
  if (userId === null) return;
  const key = keyFor(flag, userId);
  memory.add(key);
  try {
    globalThis.localStorage?.setItem(key, "1");
  } catch {
    // The in-memory copy above keeps the choice for this tab.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // Another tab of the same person closed the banner or visited the page.
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || isBlackFridayKey(event.key)) listener();
  };
  globalThis.addEventListener?.("storage", onStorage);
  return () => {
    listeners.delete(listener);
    globalThis.removeEventListener?.("storage", onStorage);
  };
}

/** Whether the flag is set for this person, and a setter. An unknown person reads as "not set". */
export function useBlackFridayFlag(flag: Flag, userId: string | null): readonly [boolean, () => void] {
  const value = useSyncExternalStore(
    subscribe,
    () => readBlackFridayFlag(flag, userId),
    () => false,
  );
  const set = useCallback(() => setBlackFridayFlag(flag, userId), [flag, userId]);
  return [value, set] as const;
}

/** Test seam: forget the in-memory copies. */
export function resetBlackFridayUiStateForTests(): void {
  memory.clear();
}
