import { type SidebarZone, type ZoneBadge, type ZoneCounts, zoneBadge } from "../project/sidebar-zone";
import type { NavSectionId } from "./section-for-path";

/** What the rail shows beside a section: Tasks and Messages carry what is waiting for the reader, the rest nothing. */
export function railBadge(id: NavSectionId, counts: ZoneCounts): ZoneBadge | null {
  if (id === "tasks" || id === "messages") return zoneBadge(id as SidebarZone, counts);
  return null;
}
