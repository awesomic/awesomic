import type { AgentRuntimeCapabilityConfig } from "@/agent/capabilities/runtime-config.ts";
import { validateRemoteMcpUrl } from "@/security/egress-policy.ts";
import { ValidationError } from "@/shared/index.ts";
import type { McpToolManifestItem } from "./mcp-manifest.ts";
import { canAttachMcpDirectly, deriveMcpToolPermissions } from "./mcp-permissions.ts";

export type RuntimeMcpTransportKind = "streamable_http" | "somic_gateway" | "stdio" | "sse_legacy";

export interface RuntimeMcpDescriptor {
  serverKey: string;
  /**
   * team_private is a custom app someone on the team registered: its creator for
   * Just me, a project editor for a project, a team admin for the team. Its trust
   * is that person's choice, not a team admin review; only the origin scope may
   * edit, delete, or rebind it.
   */
  sourceKind: "team_private" | "catalog";
  transportKind: RuntimeMcpTransportKind;
  endpointUrl: string | null;
  toolManifest: McpToolManifestItem[];
  requiresGateway: boolean;
  /** Decrypted auth headers for direct (non-gateway) remote tools. */
  headers?: Record<string, string>;
  launchConfig?: Record<string, unknown>;
}

export interface MergeRuntimeMcpOptions {
  /**
   * When provided, a descriptor that fails validation is skipped (and reported
   * here) instead of aborting the whole merge. Without it the function throws on
   * the first invalid descriptor, preserving the strict validator contract used
   * by callers that build a single descriptor. The agent worker passes this so
   * one misconfigured installed tool can never silently drop every other tool.
   */
  onInvalid?: (serverKey: string, error: Error) => void;
}

export const USER_TOOL_PREFIX = "tool_";
const BUILT_IN_MCP_SERVERS = new Set(["browser", "imagegen", "deploy", "quality", "templates", "somic_user", "skills"]);
const USER_TOOL_SERVER_KEY_REGEX = /^tool_[a-z0-9_]+$/;
/** Shared shape of every runtime MCP tool name: `mcp__<serverKey>__<tool>`. */
const MCP_TOOL_NAME_PREFIX = "mcp__";
const MCP_TOOL_NAME_SEPARATOR = "__";
const INSTALLED_CONNECTOR_NAMESPACE_PREFIX = `${MCP_TOOL_NAME_PREFIX}${USER_TOOL_PREFIX}`;

export interface InstalledConnectorToolName {
  /** Runtime MCP server key, e.g. `tool_github_prs`. */
  serverKey: string;
  /** Vendor-side tool name as published in the connector's manifest. */
  connectorToolName: string;
}

export function mcpServerKeyForSlug(slug: string): string {
  return `${USER_TOOL_PREFIX}${slug.replaceAll("-", "_")}`;
}

/** The one place a runtime tool name is assembled from its two parts. */
export function installedConnectorToolName(serverKey: string, connectorToolName: string): string {
  return `${MCP_TOOL_NAME_PREFIX}${serverKey}${MCP_TOOL_NAME_SEPARATOR}${connectorToolName}`;
}

/**
 * Whether a runtime tool name is in the installed-connector namespace at all.
 * Namespace membership is decidable from the prefix alone, because built-in
 * Studio MCP servers never use the `tool_` prefix and `validateRuntimeDescriptor`
 * rejects any installed server key that does not. WHICH connector owns the call
 * is a separate question — see `parseInstalledConnectorToolName`.
 */
export function isInstalledConnectorToolName(toolName: string): boolean {
  return toolName.startsWith(INSTALLED_CONNECTOR_NAMESPACE_PREFIX);
}

/**
 * Splits a runtime tool name back into the installed connector that owns it,
 * using the server keys actually attached to the turn.
 *
 * The name is NOT splittable on its own. `mcp_servers.slug` permits repeated
 * hyphens (`foo--bar`) and `mcpServerKeyForSlug` maps every hyphen to `_`, so a
 * server key can itself contain the `__` separator; vendor tool names may
 * contain `__` as well, plus the `.`, `:` and `-` that `parseMcpToolManifest`
 * permits. Only the attached key set resolves that, and every caller has it:
 * the merged runtime config for prompt grouping, the turn's `resolved_for_turn`
 * rows for telemetry attribution.
 *
 * Returns null for built-in and non-MCP tools, for a server that is not
 * attached, and — deliberately — when two attached keys both explain the same
 * name. A misattributed connector is worse than a dropped one: the whole point
 * of this telemetry is to say which connector failed.
 */
export function parseInstalledConnectorToolName(
  toolName: string,
  runtimeServerKeys: Iterable<string>,
): InstalledConnectorToolName | null {
  if (!isInstalledConnectorToolName(toolName)) return null;

  let resolved: InstalledConnectorToolName | null = null;
  for (const serverKey of runtimeServerKeys) {
    if (!serverKey.startsWith(USER_TOOL_PREFIX)) continue;
    const prefix = `${MCP_TOOL_NAME_PREFIX}${serverKey}${MCP_TOOL_NAME_SEPARATOR}`;
    if (!toolName.startsWith(prefix)) continue;
    const connectorToolName = toolName.slice(prefix.length);
    if (!connectorToolName) continue;
    if (resolved && resolved.serverKey !== serverKey) return null;
    resolved = { serverKey, connectorToolName };
  }
  return resolved;
}

export function mergeRuntimeMcpConfig(
  baseConfig: AgentRuntimeCapabilityConfig,
  descriptors: readonly RuntimeMcpDescriptor[],
  options: MergeRuntimeMcpOptions = {},
): AgentRuntimeCapabilityConfig {
  if (descriptors.length === 0) return baseConfig;

  const nextServers = { ...(baseConfig.mcpServers ?? {}) };
  const nextTools = new Set(baseConfig.allowedTools);
  const nextDisallowedTools = new Set(baseConfig.disallowedTools ?? []);

  for (const descriptor of descriptors) {
    let serverConfig: NonNullable<AgentRuntimeCapabilityConfig["mcpServers"]>[string];
    try {
      validateRuntimeDescriptor(descriptor, nextServers);
      serverConfig = runtimeServerConfig(descriptor);
    } catch (err) {
      if (options.onInvalid) {
        options.onInvalid(descriptor.serverKey, err instanceof Error ? err : new Error(String(err)));
        continue;
      }
      throw err;
    }
    nextServers[descriptor.serverKey] = serverConfig;

    for (const permission of deriveMcpToolPermissions(descriptor.toolManifest)) {
      const runtimeToolName = installedConnectorToolName(descriptor.serverKey, permission.toolName);
      if (permission.policy === "always_deny") {
        nextTools.delete(runtimeToolName);
        nextDisallowedTools.add(runtimeToolName);
        continue;
      }
      nextTools.add(runtimeToolName);
    }
  }

  return {
    ...baseConfig,
    allowedTools: [...nextTools],
    ...(nextDisallowedTools.size > 0 ? { disallowedTools: [...nextDisallowedTools] } : {}),
    mcpServers: nextServers,
  };
}

function validateRuntimeDescriptor(
  descriptor: RuntimeMcpDescriptor,
  existingServers: NonNullable<AgentRuntimeCapabilityConfig["mcpServers"]>,
): void {
  if (!descriptor.serverKey.startsWith(USER_TOOL_PREFIX) || !USER_TOOL_SERVER_KEY_REGEX.test(descriptor.serverKey)) {
    throw new ValidationError("Installed MCP server keys must use the tool_<slug> namespace");
  }
  if (BUILT_IN_MCP_SERVERS.has(descriptor.serverKey) || Object.hasOwn(existingServers, descriptor.serverKey)) {
    throw new ValidationError(`MCP server key collision: ${descriptor.serverKey}`);
  }
  if (descriptor.transportKind === "stdio") {
    throw new ValidationError("Arbitrary tenant stdio MCP servers are not supported");
  }
  if (descriptor.transportKind === "sse_legacy") {
    throw new ValidationError("Legacy SSE MCP transport is not enabled for installed tools");
  }
  if (!descriptor.endpointUrl) {
    throw new ValidationError("Installed MCP tools require an HTTPS gateway or remote endpoint");
  }
  const egress = validateRemoteMcpUrl(descriptor.endpointUrl);
  if (!egress.ok) {
    throw new ValidationError(`Installed MCP endpoint violates egress policy: ${egress.reason ?? "blocked"}`);
  }
  if (descriptor.requiresGateway && descriptor.transportKind !== "somic_gateway") {
    throw new ValidationError("Secret-bearing or write-capable MCP tools must use the Awesomic gateway");
  }
  if (
    descriptor.sourceKind !== "team_private" &&
    descriptor.transportKind === "streamable_http" &&
    !canAttachMcpDirectly(descriptor.toolManifest)
  ) {
    throw new ValidationError("Direct remote MCP is limited to read-only tools");
  }
}

function runtimeServerConfig(
  descriptor: RuntimeMcpDescriptor,
): NonNullable<AgentRuntimeCapabilityConfig["mcpServers"]>[string] {
  if (descriptor.transportKind === "somic_gateway" || descriptor.transportKind === "streamable_http") {
    const url = descriptor.endpointUrl;
    if (!url) throw new ValidationError("Installed MCP tools require an endpoint URL");
    const hasHeaders = descriptor.headers && Object.keys(descriptor.headers).length > 0;
    return {
      type: "http",
      url,
      // alwaysLoad keeps the tools in the turn-1 catalog instead of deferring
      // them behind tool-search — installed tools the user opted into should be
      // visible to the agent immediately, like the built-in MCP servers.
      alwaysLoad: true,
      ...(hasHeaders ? { headers: descriptor.headers } : {}),
    };
  }
  throw new ValidationError(`Unsupported MCP transport: ${descriptor.transportKind}`);
}
