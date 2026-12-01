import { gateAppRuntimeMcpServers, readAppRuntimeMcpReady } from "@/agent/app-runtime-mcp-gate.ts";
import type { AgentRuntimeCapabilityConfig } from "@/agent/capabilities/runtime-config.ts";
import { gateStudioDocsMcpServers, readStudioDocsMcpReady } from "@/agent/studio-docs-mcp-gate.ts";
import { runnerSupportsMcpBundleReadiness } from "@/runtime/runner-bootstrap.ts";
import type { RuntimeProxyTokens } from "@/runtime/runtime-proxy-tokens.ts";
import {
  isRunnerRuntimeProvider,
  parseRuntimeMcpBundleReadiness,
  RUNTIME_MCP_BUNDLE_NAMES,
  RUNTIME_MCP_BUNDLES_READY_KEY,
  type RuntimeBackendKind,
  type RuntimeMcpBundleName,
} from "@/runtime/runtime-wire.ts";

type McpServers = AgentRuntimeCapabilityConfig["mcpServers"];
export type RunnerMcpBundleDropReason =
  | "bundle_not_ready"
  | "missing_broker_token"
  | "unsupported_bootstrap"
  | "unsupported_runner_version";
export interface RunnerMcpBundleDrop {
  bundle: RuntimeMcpBundleName;
  reason: RunnerMcpBundleDropReason;
}

const REQUIRED_BROKER_TOKENS = {
  app_runtime: ["appRuntime"],
  studio_docs: [],
  project_files: ["templatesRag", "projectFilesMutation"],
  quality: [],
  imagegen: ["openrouterImage"],
  browser: ["browser"],
} as const satisfies Record<RuntimeMcpBundleName, readonly (keyof RuntimeProxyTokens)[]>;

function dropMissingBrokerTokens(
  mcpServers: McpServers,
  proxyTokens: RuntimeProxyTokens | null | undefined,
): { mcpServers: McpServers; dropped: RunnerMcpBundleDrop[] } {
  if (!mcpServers) return { mcpServers, dropped: [] };
  const servers = { ...mcpServers };
  const dropped: RunnerMcpBundleDrop[] = [];
  for (const bundle of RUNTIME_MCP_BUNDLE_NAMES) {
    if (!Object.hasOwn(servers, bundle) || !REQUIRED_BROKER_TOKENS[bundle].some((token) => !proxyTokens?.[token])) {
      continue;
    }
    delete servers[bundle];
    dropped.push({ bundle, reason: "missing_broker_token" });
  }
  return { mcpServers: servers, dropped };
}

function dropUnavailable(
  mcpServers: McpServers,
  readiness: Partial<Record<RuntimeMcpBundleName, boolean>>,
  reason: RunnerMcpBundleDropReason,
): { mcpServers: McpServers; dropped: RunnerMcpBundleDrop[] } {
  if (!mcpServers) return { mcpServers, dropped: [] };
  const servers = { ...mcpServers };
  const dropped: RunnerMcpBundleDrop[] = [];
  for (const bundle of RUNTIME_MCP_BUNDLE_NAMES) {
    if (!Object.hasOwn(servers, bundle) || readiness[bundle] === true) continue;
    delete servers[bundle];
    dropped.push({ bundle, reason });
  }
  return { mcpServers: servers, dropped };
}

/**
 * The single runner MCP admission gate. Daemon v15+ reports the complete map;
 * older daemons use only the two readiness flags they already understood and
 * cannot admit bundles whose per-bundle state they cannot report.
 */
export function runnerMcpBundleGate(input: {
  mcpServers: McpServers;
  backendKind: RuntimeBackendKind;
  server: {
    id: string;
    runner_version: string | null;
    bootstrap_version: string | null;
    provider_metadata: Record<string, unknown> | null;
  } | null;
  proxyTokens: RuntimeProxyTokens | null | undefined;
  log: { warn(message: string, fields?: Record<string, unknown>): void };
  logFields: Record<string, unknown>;
}): { mcpServers: McpServers; dropped: RunnerMcpBundleDrop[] } {
  if (!isRunnerRuntimeProvider(input.backendKind)) return { mcpServers: input.mcpServers, dropped: [] };
  const { server } = input;
  if (runnerSupportsMcpBundleReadiness(server?.runner_version)) {
    const readiness = parseRuntimeMcpBundleReadiness(server?.provider_metadata?.[RUNTIME_MCP_BUNDLES_READY_KEY]) ?? {};
    const readinessResult = dropUnavailable(input.mcpServers, readiness, "bundle_not_ready");
    const tokenResult = dropMissingBrokerTokens(readinessResult.mcpServers, input.proxyTokens);
    const result = {
      mcpServers: tokenResult.mcpServers,
      dropped: [...readinessResult.dropped, ...tokenResult.dropped],
    };
    if (result.dropped.length > 0) {
      input.log.warn("runner MCP bundle readiness refused unavailable tools", {
        ...input.logFields,
        server_id: server?.id ?? null,
        runner_version: server?.runner_version ?? null,
        dropped: result.dropped,
      });
    }
    return result;
  }

  const appRuntime = gateAppRuntimeMcpServers({
    mcpServers: input.mcpServers,
    backendKind: input.backendKind,
    bootstrapVersion: server?.bootstrap_version,
    appRuntimeMcpReady: readAppRuntimeMcpReady(server?.provider_metadata),
  });
  const studioDocs = gateStudioDocsMcpServers({
    mcpServers: appRuntime.mcpServers,
    backendKind: input.backendKind,
    bootstrapVersion: server?.bootstrap_version,
    studioDocsMcpReady: readStudioDocsMcpReady(server?.provider_metadata),
  });
  const legacyReady: Partial<Record<RuntimeMcpBundleName, boolean>> = {
    app_runtime: !appRuntime.droppedAppRuntime,
    studio_docs: !studioDocs.droppedStudioDocs,
  };
  const legacyResult = dropUnavailable(studioDocs.mcpServers, legacyReady, "unsupported_runner_version");
  const tokenResult = dropMissingBrokerTokens(legacyResult.mcpServers, input.proxyTokens);
  const result = { mcpServers: tokenResult.mcpServers, dropped: [...legacyResult.dropped, ...tokenResult.dropped] };
  if (appRuntime.droppedAppRuntime) {
    result.dropped.push({ bundle: "app_runtime", reason: appRuntime.dropReason ?? "bundle_not_ready" });
  }
  if (studioDocs.droppedStudioDocs) {
    result.dropped.push({ bundle: "studio_docs", reason: studioDocs.dropReason ?? "bundle_not_ready" });
  }
  if (result.dropped.length > 0) {
    input.log.warn("runner MCP bundle readiness refused unavailable tools", {
      ...input.logFields,
      server_id: server?.id ?? null,
      runner_version: server?.runner_version ?? null,
      bootstrap_version: server?.bootstrap_version ?? null,
      dropped: result.dropped,
    });
  }
  return result;
}
