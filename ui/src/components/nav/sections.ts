import { ChartColumn, Compass, Folder, MessageCircle, Settings, SquareCheckBig } from "lucide-react";
import type { ComponentType } from "react";
import { ADMIN_SECTIONS } from "@/lib/admin-sections";
import { type NavSectionId, sectionForPath } from "./section-for-path";

/** The query that marks Recents as Chats' home in the URL itself. */
export const CHATS_HOME_QUERY_KEY = "in";
export const CHATS_HOME_QUERY_VALUE = "chats";

/** Whether a location's query string carries Chats' marker. */
export function hasChatsHomeMarker(search: string): boolean {
  return new URLSearchParams(search).get(CHATS_HOME_QUERY_KEY) === CHATS_HOME_QUERY_VALUE;
}

export interface NavSectionContext {
  /** The signed-in user's global role. */
  role: string | null | undefined;
  chatV1: boolean;
}

export interface NavSection {
  id: NavSectionId;
  /** The label under the rail icon and the panel heading. At most eight characters, so it never wraps. */
  label: string;
  /** What the rail prints under the icon when `label` is too long for it. The full name stays the tooltip and the accessible name. */
  railLabel?: string;
  icon: ComponentType<{ className?: string }>;
  /** Where the section opens the first time, and where a click on its active rail item goes. */
  homePath: string;
  /** A click on the rail item always opens the home page, never the page that was open last. */
  alwaysOpensHome?: boolean;
  /** The digit of the Cmd/Ctrl shortcut. Fixed per section, so a hidden section never renumbers the rest. */
  shortcutDigit: 1 | 2 | 3 | 4 | 5 | 6;
  visible(ctx: NavSectionContext): boolean;
}

export const NAV_SECTIONS: readonly NavSection[] = [
  {
    id: "messages",
    label: "Chats",
    icon: MessageCircle,
    homePath: `/recents?${CHATS_HOME_QUERY_KEY}=${CHATS_HOME_QUERY_VALUE}`,
    alwaysOpensHome: true,
    shortcutDigit: 1,
    visible: (ctx) => ctx.chatV1,
  },
  {
    id: "tasks",
    label: "Tasks",
    icon: SquareCheckBig,
    homePath: "/board",
    alwaysOpensHome: true,
    shortcutDigit: 2,
    visible: () => true,
  },
  {
    id: "projects",
    label: "Projects",
    icon: Folder,
    homePath: "/projects",
    shortcutDigit: 3,
    visible: () => true,
  },
  {
    id: "explore",
    label: "Explore",
    icon: Compass,
    homePath: "/explore",
    shortcutDigit: 4,
    visible: () => true,
  },
  {
    id: "settings",
    label: "Settings",
    icon: Settings,
    homePath: "/settings/account",
    shortcutDigit: 5,
    visible: () => true,
  },
  {
    id: "admin",
    label: "Admin",
    icon: ChartColumn,
    homePath: "/admin/dashboard",
    shortcutDigit: 6,
    // An edition without the admin area lists no admin sections, so it has no Admin rail item either.
    visible: (ctx) => ctx.role === "admin" && ADMIN_SECTIONS.length > 0,
  },
];

export function getNavSection(id: NavSectionId): NavSection {
  const section = NAV_SECTIONS.find((candidate) => candidate.id === id);
  if (!section) throw new Error(`Unknown nav section: ${id}`);
  return section;
}

export function visibleNavSections(ctx: NavSectionContext): NavSection[] {
  return NAV_SECTIONS.filter((section) => section.visible(ctx));
}

export function isNavSectionId(value: unknown): value is NavSectionId {
  return NAV_SECTIONS.some((section) => section.id === value);
}

/**
 * Where a click on a rail item goes: the page last open in that section (kept for this tab only), or the
 * section's home. A remembered path that no longer belongs to the section is ignored.
 */
export function navTarget(id: NavSectionId, lastRoute: string | null): string {
  const section = getNavSection(id);
  if (!section.alwaysOpensHome && lastRoute && sectionForPath(pathOnly(lastRoute)) === id) return lastRoute;
  return section.homePath;
}

function pathOnly(route: string): string {
  const end = route.search(/[?#]/);
  return end === -1 ? route : route.slice(0, end);
}

const isChatPage = (pathname: string) => /^\/(tasks|t)\/[^/]+/.test(pathname);

/**
 * The section a page opens in. A chat page belongs to Tasks, but a project's chats are listed in the Projects
 * panel too: with Projects open, a chat page keeps it open, so opening, reloading or re-entering a chat from
 * there (a tab, a Files or Preview switch, Back) does not swap the panel to Tasks.
 */
export function routeSectionFor(
  pathname: string,
  pathSection: NavSectionId | null,
  stored: NavSectionId | null,
): NavSectionId | null {
  return pathSection === "tasks" && stored === "projects" && isChatPage(pathname) ? "projects" : pathSection;
}

/** The section to show: the route's own, else the one that was open, else Tasks. A hidden section falls back to Tasks. */
export function resolveActiveSection(
  routeSection: NavSectionId | null,
  stored: NavSectionId | null,
  ctx: NavSectionContext,
): NavSectionId {
  const candidate = routeSection ?? stored ?? "tasks";
  return getNavSection(candidate).visible(ctx) ? candidate : "tasks";
}
