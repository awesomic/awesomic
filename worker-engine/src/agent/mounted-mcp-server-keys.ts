import type { AgentProviderId } from "@/shared/types/events.ts";

/**
 * The MCP servers a turn can really call, which is what the prompt may tell the
 * agent it has. Claude runs in-process SDK servers (`{ type: "sdk", instance }`);
 * every other provider writes only `command` or `url` entries into its own
 * config and skips an in-process object, so on those lanes such an entry is
 * not mounted and must not be advertised.
 */
export function mountedMcpServerKeys(provider: AgentProviderId, servers: Record<string, unknown>): string[] {
  return Object.entries(servers)
    .filter(([, entry]) => provider === "claude" || isExternallyLaunchable(entry))
    .map(([name]) => name);
}

function isExternallyLaunchable(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const { command, url } = entry as { command?: unknown; url?: unknown };
  return typeof command === "string" || typeof url === "string";
}
