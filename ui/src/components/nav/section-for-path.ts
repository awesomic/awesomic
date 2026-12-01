/** The places the icon rail opens. Help and the account menu are menus, not sections. */
export type NavSectionId = "tasks" | "projects" | "messages" | "explore" | "settings" | "admin";

const underPath = (pathname: string, base: string) => pathname === base || pathname.startsWith(`${base}/`);

/**
 * Route prefixes per section. Every route registered in App.tsx under the studio shell, settings or
 * admin is listed here or is deliberately neutral (`/u/:id`, `/showcase/:id`, `/link`, `/pricing`, `/download`, `/apps/connected`).
 * Redirect-only routes (`/skills`, `/apps`, `/tools`, `/trends`, `/explore-luma`) sit with the page they land on.
 */
const SECTION_PATHS: ReadonlyArray<readonly [NavSectionId, readonly string[]]> = [
  ["messages", ["/messages", "/chats"]],
  ["settings", ["/settings", "/referrals"]],
  ["admin", ["/admin"]],
  [
    "explore",
    [
      "/explore",
      "/explore-luma",
      "/video-studio",
      "/submissions",
      "/trends",
      "/skills",
      "/apps",
      "/tools",
      "/agent-tools",
    ],
  ],
  ["projects", ["/projects"]],
  ["tasks", ["/board", "/tasks", "/t", "/recents", "/inbox", "/scheduled", "/new", "/new-task"]],
];

/** The section a route belongs to, or null for a neutral page that keeps whichever section was open. */
export function sectionForPath(pathname: string): NavSectionId | null {
  for (const [id, bases] of SECTION_PATHS) {
    if (bases.some((base) => underPath(pathname, base))) return id;
  }
  return null;
}
