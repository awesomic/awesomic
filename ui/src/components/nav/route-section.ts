import { EXPLORE_PATH, isNewTaskNavigationState, NEW_TASK_PATH } from "@/lib/new-task-path";
import { keptSection } from "./keep-section";
import type { NavSectionId } from "./section-for-path";
import { sectionForPath } from "./section-for-path";
import { hasChatsHomeMarker, routeSectionFor } from "./sections";

/**
 * The section a location opens, before falling back to the stored one: New task (at Recents, or Explore before the first chat, with the
 * new-task state) opens Tasks; a navigation that names its section (a rail item, a shortcut, a panel row
 * kept under its section) opens that one; Recents carrying Chats' URL marker (`?in=chats`) opens Chats, since the
 * marker survives a reload and a link opened in a new tab where history state does not; otherwise the route
 * decides, with a chat page staying in Projects while Projects is open.
 */
export function routeSectionForLocation(
  pathname: string,
  state: unknown,
  stored: NavSectionId | null,
  search = "",
): NavSectionId | null {
  if ((pathname === NEW_TASK_PATH || pathname === EXPLORE_PATH) && isNewTaskNavigationState(state)) return "tasks";
  const kept = keptSection(state);
  if (kept) return kept;
  if (pathname === "/recents" && hasChatsHomeMarker(search)) return "messages";
  return routeSectionFor(pathname, sectionForPath(pathname), stored);
}
