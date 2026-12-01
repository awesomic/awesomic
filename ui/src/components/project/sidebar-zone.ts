/** The two sides of the left navigation: where the work is, and where the people are. */
export type SidebarZone = "tasks" | "messages";

const MESSAGES_PATHS = ["/messages", "/chats"];
const TASKS_PATHS = ["/board", "/tasks", "/recents", "/projects", "/explore", "/new", "/new-task"];
const underPath = (pathname: string, base: string) => pathname === base || pathname.startsWith(`${base}/`);

/** The zone a route belongs to, or null for a neutral page (settings, admin, docs) that keeps whichever zone was open. */
export function zoneForPath(pathname: string): SidebarZone | null {
  if (MESSAGES_PATHS.some((base) => underPath(pathname, base))) return "messages";
  if (TASKS_PATHS.some((base) => underPath(pathname, base))) return "tasks";
  return null;
}

export function parseStoredZone(raw: string | null): SidebarZone {
  return raw === "messages" ? "messages" : "tasks";
}

/** What the reader still owes each zone: the Tasks count, and Messages as a number or, with only plain unread, a dot. */
export type ZoneCounts = { tasks: number; messages: number; messagesDot: number };
export type ZoneBadge = { count: number; dot: boolean; ariaLabel: string };

export function zoneBadge(zone: SidebarZone, counts: ZoneCounts): ZoneBadge {
  if (zone === "tasks") {
    return {
      count: counts.tasks,
      dot: false,
      ariaLabel: counts.tasks > 0 ? `Tasks, ${counts.tasks} need you` : "Tasks",
    };
  }
  if (counts.messages > 0) {
    return { count: counts.messages, dot: false, ariaLabel: `Chats, ${counts.messages} need you` };
  }
  return counts.messagesDot > 0
    ? { count: 0, dot: true, ariaLabel: "Chats, new messages" }
    : { count: 0, dot: false, ariaLabel: "Chats" };
}
