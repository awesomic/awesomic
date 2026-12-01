/**
 * DigitalOcean readiness gate for the optional public Studio Docs bundle.
 * Pure and fail-open for the turn: unsupported or missing bundles remove only
 * `studio_docs`; all other MCP servers and provider execution continue.
 */

import type { AgentRuntimeCapabilityConfig } from "@/agent/capabilities/runtime-config.ts";
import { STUDIO_DOCS_MCP_SERVER } from "@/agent/capabilities/studio-docs-tool.ts";
import { runnerSupportsStudioDocsMcp } from "@/runtime/runner-bootstrap.ts";
import { isRunnerRuntimeProvider, type RuntimeBackendKind, STUDIO_DOCS_MCP_READY_KEY } from "@/runtime/runtime-wire.ts";

type McpServers = AgentRuntimeCapabilityConfig["mcpServers"];

type StudioDocsMcpDropReason = "unsupported_bootstrap" | "bundle_not_ready";

export function readStudioDocsMcpReady(providerMetadata: Record<string, unknown> | null | undefined): boolean {
  return providerMetadata?.[STUDIO_DOCS_MCP_READY_KEY] === true;
}

export function gateStudioDocsMcpServers(input: {
  mcpServers: McpServers;
  backendKind: RuntimeBackendKind;
  bootstrapVersion?: string | null;
  studioDocsMcpReady?: boolean;
}): {
  mcpServers: McpServers;
  droppedStudioDocs: boolean;
  dropReason?: StudioDocsMcpDropReason;
} {
  if (!isRunnerRuntimeProvider(input.backendKind)) {
    return { mcpServers: input.mcpServers, droppedStudioDocs: false };
  }
  const dropReason: StudioDocsMcpDropReason | undefined = !runnerSupportsStudioDocsMcp(input.bootstrapVersion)
    ? "unsupported_bootstrap"
    : input.studioDocsMcpReady === true
      ? undefined
      : "bundle_not_ready";
  if (!dropReason || !input.mcpServers || !Object.hasOwn(input.mcpServers, STUDIO_DOCS_MCP_SERVER)) {
    return { mcpServers: input.mcpServers, droppedStudioDocs: false };
  }
  const { [STUDIO_DOCS_MCP_SERVER]: _dropped, ...rest } = input.mcpServers;
  return { mcpServers: rest, droppedStudioDocs: true, dropReason };
}
