import { describe, expect, test } from "bun:test";
import { RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import type { AgentRuntimeCapabilityConfig } from "../capabilities/runtime-config";
import { resolveRoute } from "../model-capabilities/resolve-route";
import { revalidateRouteDecision } from "../model-capabilities/revalidate";
import { acquiredRuntimeRouteFacts } from "../route-facts";
import { runnerMcpBundleGate } from "../runner-mcp-bundle-gate";

const BROWSER_SERVER: NonNullable<AgentRuntimeCapabilityConfig["mcpServers"]>[string] = {
  type: "stdio",
  command: "bun",
  args: ["browser"],
};
const SERVERS: NonNullable<AgentRuntimeCapabilityConfig["mcpServers"]> = {
  app_runtime: { type: "stdio", command: "bun", args: ["app"] },
  studio_docs: { type: "stdio", command: "bun", args: ["docs"] },
  project_files: { type: "stdio", command: "bun", args: ["files"] },
  quality: { type: "stdio", command: "bun", args: ["quality"] },
  imagegen: { type: "stdio", command: "bun", args: ["imagegen"] },
  browser: BROWSER_SERVER,
  studio_plan: { type: "stdio", command: "bun", args: ["plan"] },
};
const log = { warn() {} };
const proxyTokens = {
  llmOpenai: "rt_openai",
  llmAnthropic: "rt_anthropic",
  llmCursor: "rt_cursor",
  llmOpenrouter: "rt_openrouter",
  openrouterImage: "rt_image",
  templatesRag: "rt_templates",
  projectFilesMutation: "rt_project_files",
  videoStudio: "rt_video",
  appRuntime: "rt_app",
  browser: "rt_browser",
};

describe("runner MCP bundle gate", () => {
  test("host and Vercel configs pass untouched", () => {
    for (const backendKind of ["host", "vercel"] as const) {
      expect(
        runnerMcpBundleGate({ mcpServers: SERVERS, backendKind, server: null, proxyTokens: null, log, logFields: {} }),
      ).toEqual({ mcpServers: SERVERS, dropped: [] });
    }
  });

  test("daemon v15 gates every runner provider bundle from one readiness map", () => {
    for (const backendKind of ["digitalocean", RUNTIME_PROVIDER_CLOUD_RUNNER] as const) {
      const result = runnerMcpBundleGate({
        mcpServers: SERVERS,
        backendKind,
        server: {
          id: "server-1",
          runner_version: "runner-daemon-v15",
          bootstrap_version: "runner-cloud-init-v22",
          provider_metadata: {
            mcp_bundles_ready: {
              app_runtime: true,
              studio_docs: true,
              project_files: true,
              quality: true,
              imagegen: false,
              browser: true,
            },
          },
        },
        proxyTokens,
        log,
        logFields: {},
      });
      expect(Object.keys(result.mcpServers ?? {}).sort()).toEqual([
        "app_runtime",
        "browser",
        "project_files",
        "quality",
        "studio_docs",
        "studio_plan",
      ]);
      expect(result.dropped).toEqual([{ bundle: "imagegen", reason: "bundle_not_ready" }]);
    }
  });

  test("a reported-ready bundle without its issued broker token is removed honestly", () => {
    const result = runnerMcpBundleGate({
      mcpServers: { imagegen: { type: "stdio", command: "bun", args: ["imagegen"] } },
      backendKind: "digitalocean",
      server: {
        id: "server-j4",
        runner_version: "runner-daemon-v15",
        bootstrap_version: "runner-cloud-init-v22",
        provider_metadata: { mcp_bundles_ready: { imagegen: true } },
      },
      proxyTokens: { ...proxyTokens, openrouterImage: "" },
      log,
      logFields: {},
    });
    expect(result.mcpServers).toEqual({});
    expect(result.dropped).toEqual([{ bundle: "imagegen", reason: "missing_broker_token" }]);
  });

  test("browser remains in the runner intersection only when readiness and its token are both present", () => {
    const server = {
      id: "server-browser",
      runner_version: "runner-daemon-v16",
      bootstrap_version: "runner-cloud-init-v23",
      provider_metadata: { mcp_bundles_ready: { browser: true } },
    };
    expect(
      runnerMcpBundleGate({
        mcpServers: { browser: BROWSER_SERVER },
        backendKind: "digitalocean",
        server,
        proxyTokens,
        log,
        logFields: {},
      }).mcpServers,
    ).toEqual({ browser: BROWSER_SERVER });
    expect(
      runnerMcpBundleGate({
        mcpServers: { browser: BROWSER_SERVER },
        backendKind: "digitalocean",
        server,
        proxyTokens: { ...proxyTokens, browser: undefined },
        log,
        logFields: {},
      }),
    ).toMatchObject({ mcpServers: {}, dropped: [{ bundle: "browser", reason: "missing_broker_token" }] });
  });

  test("J4: revalidation refuses a native route when a runner cannot deliver browser", () => {
    const decision = resolveRoute({
      provider: "claude",
      model: "claude-fable-5",
      effort: "high",
      facts: {
        providerEnabled: true,
        authAvailable: true,
        runtime: "host",
        filesystemAuthority: true,
        availableTools: [
          "workspace_files",
          "browser_mcp",
          "studio_docs_mcp",
          "media_mcp",
          "quality_mcp",
          "schedule_mcp",
        ],
      },
    });
    if (decision.outcome !== "decided") throw new Error(`expected decision, got ${decision.reason}`);
    const facts = acquiredRuntimeRouteFacts({
      provider: "claude",
      sandboxAcquired: true,
      filesystemPolicyCarried: true,
      deliveredMcpServers: Object.keys(SERVERS),
      personalCredentialsActive: true,
    });
    expect(revalidateRouteDecision(decision, facts)).toMatchObject({
      outcome: "unavailable",
      reason: "mcp_tool_missing",
    });
  });

  test("older daemons retain the two legacy flags and refuse unreportable bundles", () => {
    const result = runnerMcpBundleGate({
      mcpServers: SERVERS,
      backendKind: "digitalocean",
      server: {
        id: "server-old",
        runner_version: "runner-daemon-v14",
        bootstrap_version: "runner-cloud-init-v21",
        provider_metadata: { app_runtime_mcp_ready: true, studio_docs_mcp_ready: true },
      },
      proxyTokens,
      log,
      logFields: {},
    });
    expect(Object.keys(result.mcpServers ?? {}).sort()).toEqual(["app_runtime", "studio_docs", "studio_plan"]);
    expect(result.dropped).toEqual([
      { bundle: "project_files", reason: "unsupported_runner_version" },
      { bundle: "quality", reason: "unsupported_runner_version" },
      { bundle: "imagegen", reason: "unsupported_runner_version" },
      { bundle: "browser", reason: "unsupported_runner_version" },
    ]);
  });
});
