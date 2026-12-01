import { secureUuid } from "../utils/uuid";
import { STORAGE_KEYS } from "./storage-keys";

/**
 * Stable per-browser identity for an anonymous guest leaving comments on a
 * public preview. The id is generated once and persisted in localStorage so the
 * guest sees only their own comments across reloads (the backend filters by
 * guest_id). The name is what they typed on their first comment.
 */

export const MAX_GUEST_NAME_LENGTH = 80;

function read(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // Private mode / storage disabled — guest identity just won't persist.
  }
}

/** Returns the browser's guest id, generating and persisting one on first use. */
export function getOrCreateGuestId(): string {
  const existing = read(STORAGE_KEYS.guestId)?.trim();
  if (existing) return existing;
  const id = secureUuid();
  write(STORAGE_KEYS.guestId, id);
  return id;
}

/** The guest's saved display name, or null if they haven't commented yet. */
export function getGuestName(): string | null {
  const name = read(STORAGE_KEYS.guestName)?.trim();
  return name && name.length > 0 ? name : null;
}

/** Persist the guest's display name (trimmed, length-capped). No-op if blank. */
export function setGuestName(name: string): void {
  const trimmed = name.trim().slice(0, MAX_GUEST_NAME_LENGTH);
  if (trimmed.length > 0) write(STORAGE_KEYS.guestName, trimmed);
}
