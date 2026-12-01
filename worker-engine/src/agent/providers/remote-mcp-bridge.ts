import { join } from "node:path";
import { isStudioToolsMcpServer } from "@/agent/capabilities/studio-tools-broker-contract.ts";
import { createLogger } from "@/shared/logger.ts";
import type { ProviderRunOpts } from "./provider.ts";
import { INSTALLED_TOOL_MCP_SERVER_KEY_PATTERN, parseInstalledRemoteMcpEntry } from "./sandbox-mcp.ts";

const log = createLogger("remote-mcp-bridge");

type McpServers = NonNullable<ProviderRunOpts["mcpServers"]>;

/** Resolved against the worker root exactly like the built-in stdio MCP scripts. */
const REMOTE_MCP_PROXY_SCRIPT = "src/tools/mcp-remote-proxy.ts";

export interface PinnedRemoteMcpStdioEntry {
  /** Stdio launch for `mcp-remote-proxy.ts`; header values appear only as env-name refs. */
  entry: { command: string; args: string[]; env: Record<string, string> };
  /** Header values keyed by the env names `entry.env` references. The caller picks the carrying process. */
  secretEnv: Record<string, string>;
}

/**
 * A provider process on the worker host would otherwise fetch a team-owned URL
 * itself, outside the Vercel per-connection subnet deny. Route it through the
 * first-party stdio proxy, which pins the validated address, refuses redirects,
 * and exposes only this server's approved tool names (SOMIC_REMOTE_MCP_* contract
 * read by `mcp-remote-proxy.ts`).
 */
export function pinnedRemoteMcpStdioEntry(
  name: string,
  server: { url: string; headers?: Record<string, string> | null },
  allowedTools: readonly string[],
  mountedServerKeys: readonly string[],
): PinnedRemoteMcpStdioEntry {
  const { headerEnv, secretEnv } = remoteMcpHeaderEnv(name, server.headers ?? {});
  return {
    entry: {
      command: "bun",
      args: ["run", join(process.cwd(), REMOTE_MCP_PROXY_SCRIPT)],
      env: {
        SOMIC_REMOTE_MCP_ENDPOINT_URL: server.url,
        SOMIC_REMOTE_MCP_ALLOWED_TOOLS_JSON: JSON.stringify(
          allowedMcpToolNamesForServer(name, allowedTools, mountedServerKeys),
        ),
        // Always set, even empty: the proxy must never read a map inherited from its parent.
        SOMIC_REMOTE_MCP_HEADER_ENV_JSON: JSON.stringify(headerEnv),
      },
    },
    secretEnv,
  };
}

/**
 * The one predicate for which remote entries a host lane may bridge: an
 * installed `tool_*` server with a valid HTTPS transport. Every host lane
 * (Codex, Claude, OpenCode) asks this, and withholds any other `url` entry.
 */
export function bridgeableRemoteMcpEntry(
  name: string,
  server: unknown,
): ReturnType<typeof parseInstalledRemoteMcpEntry> {
  return INSTALLED_TOOL_MCP_SERVER_KEY_PATTERN.test(name) ? parseInstalledRemoteMcpEntry(server) : null;
}

/**
 * The remote entries a provider running INSIDE the sandbox may connect to
 * natively: the installed `tool_*` servers above plus the host-served
 * first-party servers `inSandboxMcpDelivery` rewrote to the studio-tools
 * broker. Host lanes keep using `bridgeableRemoteMcpEntry`; there the
 * first-party servers are in-process or stdio and never a `url`.
 */
export function sandboxRemoteMcpEntry(name: string, server: unknown): ReturnType<typeof parseInstalledRemoteMcpEntry> {
  return (
    bridgeableRemoteMcpEntry(name, server) ??
    (isStudioToolsMcpServer(name) ? parseInstalledRemoteMcpEntry(server) : null)
  );
}

export interface BridgedRemoteMcpServers {
  mcpServers: McpServers | undefined;
  /** Header values per bridged server, keyed by the env names its entry references. */
  secretEnvByServer: Record<string, Record<string, string>>;
}

/**
 * Host-lane MCP map for the Claude SDK and OpenCode. Every bridgeable entry
 * becomes the pinned stdio proxy whose env holds only header env-name refs; the
 * caller decides which process carries `secretEnvByServer`. Any other `url`
 * entry is withheld, so no host lane hands a raw remote URL to its provider.
 * Stdio and in-process entries pass through untouched.
 */
export function bridgeInstalledRemoteMcpServers(
  mcpServers: McpServers | undefined,
  allowedTools: readonly string[],
): BridgedRemoteMcpServers {
  const secretEnvByServer: Record<string, Record<string, string>> = {};
  if (!mcpServers) return { mcpServers, secretEnvByServer };
  const out: Record<string, unknown> = {};
  for (const [name, server] of Object.entries(mcpServers)) {
    if (!server || typeof server !== "object" || !("url" in server)) {
      out[name] = server;
      continue;
    }
    const remote = bridgeableRemoteMcpEntry(name, server);
    if (!remote) {
      log.warn("Host lane withheld a remote MCP server it cannot pin", { server: name });
      continue;
    }
    const { entry, secretEnv } = pinnedRemoteMcpStdioEntry(name, remote, allowedTools, Object.keys(mcpServers));
    if (Object.keys(secretEnv).length > 0) secretEnvByServer[name] = secretEnv;
    out[name] = {
      type: "stdio",
      ...entry,
      ...(remote.alwaysLoad !== undefined ? { alwaysLoad: remote.alwaysLoad } : {}),
    };
  }
  return { mcpServers: out as McpServers, secretEnvByServer };
}

/**
 * Header values move into env by name, so no config file or argv holds them:
 * `headerEnv` maps each header to its env name, `secretEnv` maps each env name to
 * its value. One naming scheme for the host proxy and Codex's native
 * `env_http_headers`.
 */
export function remoteMcpHeaderEnv(
  serverName: string,
  headers: Record<string, string>,
): { headerEnv: Record<string, string>; secretEnv: Record<string, string> } {
  const headerEnv: Record<string, string> = {};
  const secretEnv: Record<string, string> = {};
  for (const [header, value] of Object.entries(headers)) {
    const envName = remoteMcpHeaderEnvName(serverName, header);
    secretEnv[envName] = value;
    headerEnv[header] = envName;
  }
  return { headerEnv, secretEnv };
}

/**
 * The vendor tool names a turn approved for one installed server. Server keys
 * may contain `__`, so with `tool_foo` and `tool_foo__bar` both mounted,
 * `mcp__tool_foo__bar__x` belongs to the longer key and is skipped here.
 */
export function allowedMcpToolNamesForServer(
  serverName: string,
  allowedTools: readonly string[],
  mountedServerKeys: readonly string[],
): string[] {
  const prefixOf = (key: string) => `mcp__${key}__`;
  const prefix = prefixOf(serverName);
  const longer = mountedServerKeys.filter((key) => key.length > serverName.length).map(prefixOf);
  return allowedTools
    .filter((toolName) => toolName.startsWith(prefix) && !longer.some((other) => toolName.startsWith(other)))
    .map((toolName) => toolName.slice(prefix.length))
    .filter((toolName) => toolName.length > 0);
}

/** Every header env name starts here, so a shell env policy can exclude them all. */
export const REMOTE_MCP_HEADER_ENV_PREFIX = "SOMIC_MCP_HEADER_";

/**
 * Injective by construction: each part is hex-encoded (only `0-9A-F`), so the
 * `_` joiner can never be produced by either part and two different
 * (server, header) pairs can never share a name. A lossy encoding here would let
 * one app's key be sent to another app's server once lanes flatten the env.
 */
export function remoteMcpHeaderEnvName(serverName: string, header: string): string {
  return `${REMOTE_MCP_HEADER_ENV_PREFIX}${hexSegment(serverName)}_${hexSegment(header)}`;
}

function hexSegment(value: string): string {
  return Buffer.from(value, "utf8").toString("hex").toUpperCase();
}
