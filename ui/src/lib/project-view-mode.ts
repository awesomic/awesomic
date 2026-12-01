export type ProjectViewMode = "files" | "chats" | "server" | "settings" | "skills";

export function modeForPathname(pathname: string): ProjectViewMode {
  if (pathname.endsWith("/settings")) return "settings";
  if (pathname.endsWith("/server")) return "server";
  if (pathname.endsWith("/files")) return "files";
  if (pathname.endsWith("/skills")) return "skills";
  return "chats";
}
