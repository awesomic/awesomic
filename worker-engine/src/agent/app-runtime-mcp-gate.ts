/**
 * Per-runtime gate for the app_runtime MCP server.
 *
 * On a DigitalOcean droplet the app_runtime MCP is a stdio bundle that
 * cloud-init v11+ installs at RUNTIME_DROPLET_MCP_APP_RUNTIME_BUNDLE_PATH
 * (runner-bootstrap.ts). Two ways it can be absent, both of which would make the
 * agent CLI spawn a dead stdio process every turn:
 *   - a pre-v11 droplet whose immutable bootstrap never fetched it; and
 *   - a v11 droplet whose fail-open boot-time fetch hit a transient failure —
 *     the version string still reports v11 (a static systemd env), so version
 *     alone cannot prove the bundle landed.
 * So the gate keeps app_runtime ONLY when the bootstrap supports it AND the
 * daemon's heartbeat reported the bundle actually on disk
 * (APP_RUNTIME_MCP_READY_KEY in provider_metadata, read via
 * readAppRuntimeMcpReady). Host keeps the in-process server. Vercel keeps its
 * always-loaded unsupported shim until that runtime has an app-runtime
 * implementation. Every other MCP server is left untouched.
 *
 * Fail-open by design (AGENTS.md § Conditional gotchas): pure, never throws, and dropping the
 * server only removes the tool — the turn itself always proceeds. The caller
 * logs the drop (with dropReason) so a stripped tool is observable, not silent.
 */

import { APP_RUNTIME_MCP_SERVER } from "@/agent/capabilities/app-runtime-tool.ts";
import type { AgentRuntimeCapabilityConfig } from "@/agent/capabilities/runtime-config.ts";
import { runnerSupportsAppRuntimeMcp } from "@/runtime/runner-bootstrap.ts";
import {
  APP_RUNTIME_MCP_READY_KEY,
  RUNTIME_PROVIDER_CLOUD_RUNNER,
  type RuntimeBackendKind,
} from "@/runtime/runtime-wire.ts";

type McpServers = AgentRuntimeCapabilityConfig["mcpServers"];

/** Why the gate stripped app_runtime — for the caller's observability log. */
export type AppRuntimeMcpDropReason = "unsupported_bootstrap" | "bundle_not_ready";

export interface GateAppRuntimeMcpServersInput {
  mcpServers: McpServers;
  backendKind: RuntimeBackendKind;
  bootstrapVersion?: string | null;
  /** Whether the droplet's last heartbeat reported the MCP bundle on disk. */
  appRuntimeMcpReady?: boolean;
}

export interface GateAppRuntimeMcpServersResult {
  mcpServers: McpServers;
  /** True when the app_runtime entry was removed (caller logs the warning). */
  droppedAppRuntime: boolean;
  /** Populated only when droppedAppRuntime is true. */
  dropReason?: AppRuntimeMcpDropReason;
}

/**
 * Read the persisted on-disk readiness flag from a runtime server's
 * `provider_metadata` (strictly `true` only). Anything else — absent, non-bool,
 * false — reads as not-ready so the gate fails safe.
 */
export function readAppRuntimeMcpReady(providerMetadata: Record<string, unknown> | null | undefined): boolean {
  return providerMetadata?.[APP_RUNTIME_MCP_READY_KEY] === true;
}

export function gateAppRuntimeMcpServers(input: GateAppRuntimeMcpServersInput): GateAppRuntimeMcpServersResult {
  const { mcpServers, backendKind, bootstrapVersion, appRuntimeMcpReady } = input;
  switch (backendKind) {
    case "host":
      return { mcpServers, droppedAppRuntime: false };
    case "vercel":
      // Vercel exposes the explicit unsupported shim from sandbox-mcp.ts. Keep
      // it loaded so the agent receives an honest tool-level result instead of
      // silently losing the capability.
      return { mcpServers, droppedAppRuntime: false };
    case "digitalocean":
    case RUNTIME_PROVIDER_CLOUD_RUNNER:
      break;
  }

  let dropReason: AppRuntimeMcpDropReason | undefined;
  if (!runnerSupportsAppRuntimeMcp(bootstrapVersion)) dropReason = "unsupported_bootstrap";
  else if (appRuntimeMcpReady !== true) dropReason = "bundle_not_ready";
  if (!dropReason) return { mcpServers, droppedAppRuntime: false };

  // Nothing to strip → not a drop (no dead spawn possible), and no WARN noise.
  if (!mcpServers || !Object.hasOwn(mcpServers, APP_RUNTIME_MCP_SERVER)) {
    return { mcpServers, droppedAppRuntime: false };
  }
  const { [APP_RUNTIME_MCP_SERVER]: _dropped, ...rest } = mcpServers;
  return { mcpServers: rest, droppedAppRuntime: true, dropReason };
}
