/**
 * Which Studio MCP servers this turn's runtime can start, and the one notice an
 * agent gets for the ones it cannot. A Droplet installs only the bundle set in
 * `runtime/mcp-bundle-set.ts`; `providers/sandbox-mcp.ts` drops every other
 * server at delivery, and `runtime-config.ts` reads this module so the same
 * servers leave the tool grants and prompt sections too.
 */

import { runtimeStartsStudioMcp } from "@/runtime/mcp-bundle-set.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";

/** The servers among `servers` that a turn on this runtime cannot start. */
export function runtimeUnavailableMcpServers<T extends string>(
  runtimeBackendKind: RuntimeBackendKind | undefined,
  servers: readonly T[],
): ReadonlySet<T> {
  return new Set(servers.filter((server) => !runtimeStartsStudioMcp(runtimeBackendKind, server)));
}

/** Whether `tool` is served by one of the unavailable servers (`mcp__<server>__<tool>`). */
export function isToolOfUnavailableServer(tool: string, unavailable: ReadonlySet<string>): boolean {
  for (const server of unavailable) if (tool.startsWith(`mcp__${server}__`)) return true;
  return false;
}

/** `tools` without any tool of an unavailable server; applied after every other grant. */
export function withoutToolsOfUnavailableServers(tools: Iterable<string>, unavailable: ReadonlySet<string>): string[] {
  return [...tools].filter((tool) => !isToolOfUnavailableServer(tool, unavailable));
}

/**
 * The runtime-neutral notice for servers the runtime cannot start, or `undefined`
 * when there are none. It names the tools so an agent whose instructions mention
 * them neither calls them nor claims a result they would have produced.
 */
export function runtimeUnavailableToolsNotice(unavailable: Iterable<string>): string | undefined {
  const names = [...unavailable].sort().map((server) => `\`mcp__${server}__*\``);
  if (names.length === 0) return undefined;
  return [
    `These Studio tools are not available on this runtime: ${names.join(", ")}.`,
    "Do not call them or claim a result from them; when a request needs one, tell the user rather than working around it.",
  ].join(" ");
}
