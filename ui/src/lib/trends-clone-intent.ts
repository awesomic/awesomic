import { STORAGE_KEYS } from "@/lib/storage-keys";

const TTL_MS = 60 * 60 * 1000;

interface StoredIntent {
  itemId: string;
  /** The project's name, so the sign-up page can say what will be waiting; absent in an older stash. */
  title?: string;
  expiresAt: number;
}

/** A stashed intent that is still good, as the auth pages and the resume read it. */
interface CloneIntent {
  itemId: string;
  title: string | null;
}

/**
 * Stash a Trends "Copy design" intent for an unauthenticated user so the copy
 * can resume after they register or sign in. Only the gallery itemId (and its
 * title, for the sign-up page) is kept — the backend re-resolves the source (run
 * vs session) on clone, so the FE never has to know which shape the item is.
 */
export function stashCloneIntent(item: { id: string; title?: string }): void {
  try {
    const payload: StoredIntent = {
      itemId: item.id,
      ...(item.title ? { title: item.title } : {}),
      expiresAt: Date.now() + TTL_MS,
    };
    localStorage.setItem(STORAGE_KEYS.trendsCloneIntent, JSON.stringify(payload));
  } catch {
    // Storage may be unavailable in private/embedded contexts.
  }
}

function parseIntent(raw: string | null): CloneIntent | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredIntent;
    if (!parsed?.itemId || typeof parsed.expiresAt !== "number" || parsed.expiresAt < Date.now()) {
      return null;
    }
    return { itemId: parsed.itemId, title: typeof parsed.title === "string" && parsed.title ? parsed.title : null };
  } catch {
    return null;
  }
}

/** Read the stashed intent without clearing it: the sign-up page names it, the resume still consumes it. */
export function peekCloneIntent(): CloneIntent | null {
  try {
    return parseIntent(localStorage.getItem(STORAGE_KEYS.trendsCloneIntent));
  } catch {
    return null;
  }
}

/**
 * Read and clear the stashed intent (one-shot). Returns the itemId only when a
 * non-expired intent exists, so a resume runs exactly once and a stale intent
 * never hijacks a later unrelated login.
 */
export function consumeCloneIntent(): string | null {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(STORAGE_KEYS.trendsCloneIntent);
    localStorage.removeItem(STORAGE_KEYS.trendsCloneIntent);
  } catch {
    return null;
  }
  return parseIntent(raw)?.itemId ?? null;
}
