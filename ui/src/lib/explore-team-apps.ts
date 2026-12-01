import type { McpCustomScope, McpServer } from "@/api/mcp";

/** Internal agent plumbing, not something a person picks in Explore. */
const EXPLORE_HIDDEN_MCP_SLUGS: ReadonlySet<string> = new Set(["deploy", "quality"]);
/** Team MCP apps whose brand Explore already lists as a curated app: one row per brand until the team sets one up. */
const CURATED_BRAND_MCP_SLUGS: ReadonlySet<string> = new Set(["github", "slack", "figma"]);

/**
 * The team-app rows Explore shows: the team's own (custom) apps on their own, and any other MCP app
 * the catalog does not list under Your team. Left out: internal apps, Awesomic's own apps (`listed`,
 * the catalog's MCP apps, which sit among all apps), and brands the curated list covers that the team
 * has not set up.
 */
export function exploreTeamApps(
  servers: readonly McpServer[],
  listed: ReadonlySet<string>,
): { team: McpServer[]; custom: McpServer[] } {
  const team: McpServer[] = [];
  const custom: McpServer[] = [];
  for (const server of servers) {
    // A team's own app keeps its row even when it reuses one of these slugs.
    if (server.sourceKind === "team_private") {
      custom.push(server);
      continue;
    }
    if (EXPLORE_HIDDEN_MCP_SLUGS.has(server.slug) || listed.has(server.slug)) continue;
    // A brand the curated list covers stays visible once the team installed or connected it.
    if (CURATED_BRAND_MCP_SLUGS.has(server.slug) && !server.installed && !server.connected) continue;
    team.push(server);
  }
  return { team, custom };
}

export type CustomAppUser = { id?: string; teamRole: string | null; role: string } | null | undefined;

/** Short scope names used on cards and the detail header. */
const CUSTOM_APP_SCOPE_BADGE_LABELS: Record<McpCustomScope, string> = {
  user: "Just me",
  project: "Project",
  team: "Team",
};

/**
 * "Your app" is the creator's label only. Another member seeing a team- or
 * project-scoped custom app did not add it, so the badge must not claim they did.
 */
function isOwnCustomApp(tool: { sourceKind: string; createdBy: string | null }, user: CustomAppUser): boolean {
  return tool.sourceKind === "team_private" && Boolean(user?.id) && tool.createdBy === user?.id;
}

/** Who can use a custom app — `Just me` / `Project` / `Team` — or null when it is not custom or has no scope. */
export function customAppScopeLabel(tool: McpServer): string | null {
  if (tool.sourceKind !== "team_private" || !tool.scopeType) return null;
  return CUSTOM_APP_SCOPE_BADGE_LABELS[tool.scopeType];
}

/** `Your app · <scope>` / `Custom app · <scope>` badge text, or null when the app is not custom. */
export function customAppScopeBadgeLabel(tool: McpServer, user: CustomAppUser): string | null {
  if (tool.sourceKind !== "team_private") return null;
  const source = isOwnCustomApp(tool, user) ? "Your app" : "Custom app";
  const scope = customAppScopeLabel(tool);
  return scope ? `${source} · ${scope}` : source;
}

/** A custom app that signs in with OAuth and that this person has not signed in to yet. */
export function customAppNeedsSignIn(tool: Pick<McpServer, "userOauth">): boolean {
  return tool.userOauth?.state === "needs_sign_in";
}

/**
 * How many tools a saved custom app brought, honest when its server listed more than one app
 * keeps: the app's tool list holds only the first ones by name. It says "listed", not
 * "connected", because sandbox agents attach the whole server whatever the list holds.
 */
export function customAppToolCountLabel(connected: number, listed: number | null): string {
  if (listed !== null && listed > connected) return `We found ${listed} tools and listed the first ${connected}`;
  return `We found ${connected} ${connected === 1 ? "tool" : "tools"}`;
}

/** The toast after adding a custom app, honest about whether it is usable yet. */
export function customAppAddedToast(tool: Pick<McpServer, "displayName" | "userOauth">): string {
  return customAppNeedsSignIn(tool)
    ? `${tool.displayName} added — sign in to use it.`
    : `${tool.displayName} added — type / in a chat to use it.`;
}
