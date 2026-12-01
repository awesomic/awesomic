import type { NavSectionId } from "./section-for-path";
import { isNavSectionId } from "./sections";

/**
 * The location state a panel row sends when its page belongs to another section: a group with an agent in
 * Tasks › Recents opens at `/chats/…`, which is Chats, yet the reader is scanning the Tasks list and keeps
 * it. The state lives with that history entry only: a reload or a link opened elsewhere follows the route.
 */
export interface KeepSectionState {
  keepSection: NavSectionId;
}

export const keepSectionState = (section: NavSectionId): KeepSectionState => ({ keepSection: section });

/** The section a navigation asked to keep, or null for none. */
export function keptSection(state: unknown): NavSectionId | null {
  if (typeof state !== "object" || state === null) return null;
  const value = (state as { keepSection?: unknown }).keepSection;
  return isNavSectionId(value) ? value : null;
}
