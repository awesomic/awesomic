/**
 * First-party MCP servers whose handlers need the host (database, live chat
 * bus), so a sandboxed agent cannot run them in its VM. The host serves each
 * one over streamable HTTP at `${STUDIO_TOOLS_PROXY_PREFIX}/<server>`, built
 * from the same tool definitions the host-SDK lane mounts in-process, and the
 * sandbox delivery maps the turn's entry to that URL. Tool names stay
 * `mcp__<server>__<tool>` on every lane.
 *
 * Import-free on purpose: the sandbox MCP mapper reads this, and pulling the
 * tool modules (DB, scheduling, SDK) into that mapper would invert its
 * dependency direction. The names are pinned to each tool module's own
 * constant in `studio-tools-broker-contract.test.ts`.
 */
export const STUDIO_TOOLS_PROXY_PREFIX = "/proxy/studio-tools" as const;

export const STUDIO_TOOLS_MCP_SERVERS = [
  "schedule",
  "somic_user",
  "skills",
  "project_chats",
  "trends",
  "apps",
  "agents",
  "browser_tabs",
] as const;
export type StudioToolsMcpServer = (typeof STUDIO_TOOLS_MCP_SERVERS)[number];

export function isStudioToolsMcpServer(name: unknown): name is StudioToolsMcpServer {
  return typeof name === "string" && (STUDIO_TOOLS_MCP_SERVERS as readonly string[]).includes(name);
}

/** The exact endpoint for one server; `origin` is the normalized host proxy origin. */
export function studioToolsMcpUrl(origin: string, server: StudioToolsMcpServer): string {
  return `${origin}${STUDIO_TOOLS_PROXY_PREFIX}/${server}`;
}

/** The server a request path names, or null for anything but one exact known segment. */
export function studioToolsServerFromPath(pathname: string): StudioToolsMcpServer | null {
  if (!pathname.startsWith(`${STUDIO_TOOLS_PROXY_PREFIX}/`)) return null;
  const server = pathname.slice(STUDIO_TOOLS_PROXY_PREFIX.length + 1);
  return isStudioToolsMcpServer(server) ? server : null;
}
