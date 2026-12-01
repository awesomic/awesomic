import { describe, expect, test } from "bun:test";
import { APP_RUNTIME_MCP_READY_KEY } from "@/runtime/runtime-wire.ts";
import { gateAppRuntimeMcpServers, readAppRuntimeMcpReady } from "../app-runtime-mcp-gate.ts";

const APP_RUNTIME_ENTRY = {
  type: "stdio" as const,
  command: "bun",
  args: ["run", "src/tools/mcp-app-runtime.ts"],
  env: {},
};

const BROWSER_ENTRY = {
  type: "stdio" as const,
  command: "bun",
  args: ["run", "src/tools/mcp-browser.ts"],
  env: {},
};

function servers() {
  return { app_runtime: { ...APP_RUNTIME_ENTRY }, browser: { ...BROWSER_ENTRY } };
}

describe("gateAppRuntimeMcpServers", () => {
  test("keeps the in-process app_runtime server on host", () => {
    const result = gateAppRuntimeMcpServers({
      mcpServers: servers(),
      backendKind: "host",
      bootstrapVersion: null,
      appRuntimeMcpReady: false,
    });
    expect(result.droppedAppRuntime).toBe(false);
    expect(result.dropReason).toBeUndefined();
    expect(Object.keys(result.mcpServers ?? {})).toEqual(["app_runtime", "browser"]);
  });

  test("keeps the explicit unsupported app_runtime shim on Vercel", () => {
    const result = gateAppRuntimeMcpServers({
      mcpServers: servers(),
      backendKind: "vercel",
      bootstrapVersion: null,
      appRuntimeMcpReady: false,
    });
    expect(result.droppedAppRuntime).toBe(false);
    expect(result.dropReason).toBeUndefined();
    expect(Object.keys(result.mcpServers ?? {})).toEqual(["app_runtime", "browser"]);
  });




  test("strips app_runtime on a pre-v11 droplet regardless of readiness, reason=unsupported_bootstrap", () => {
    const result = gateAppRuntimeMcpServers({
      mcpServers: servers(),
      backendKind: "digitalocean",
      bootstrapVersion: "runner-cloud-init-v10",
      appRuntimeMcpReady: true, // a pre-v11 droplet can't have the bundle anyway
    });
    expect(result.droppedAppRuntime).toBe(true);
    expect(result.dropReason).toBe("unsupported_bootstrap");
    expect(result.mcpServers?.app_runtime).toBeUndefined();
    expect(result.mcpServers?.browser).toBeDefined();
  });

  test("strips app_runtime on an unknown/absent bootstrap version (fail safe)", () => {
    for (const bootstrapVersion of [null, undefined, "", "2026-06-29"]) {
      const result = gateAppRuntimeMcpServers({
        mcpServers: servers(),
        backendKind: "digitalocean",
        bootstrapVersion,
        appRuntimeMcpReady: true,
      });
      expect(result.droppedAppRuntime).toBe(true);
      expect(result.dropReason).toBe("unsupported_bootstrap");
      expect(result.mcpServers?.app_runtime).toBeUndefined();
    }
  });

  test("never throws and reports no drop when app_runtime is absent or config is undefined", () => {
    const withoutAppRuntime = gateAppRuntimeMcpServers({
      mcpServers: { browser: { ...BROWSER_ENTRY } },
      backendKind: "digitalocean",
      bootstrapVersion: "runner-cloud-init-v11",
      appRuntimeMcpReady: false,
    });
    expect(withoutAppRuntime.droppedAppRuntime).toBe(false);
    expect(Object.keys(withoutAppRuntime.mcpServers ?? {})).toEqual(["browser"]);

    const undefinedServers = gateAppRuntimeMcpServers({
      mcpServers: undefined,
      backendKind: "digitalocean",
      bootstrapVersion: null,
    });
    expect(undefinedServers.droppedAppRuntime).toBe(false);
    expect(undefinedServers.mcpServers).toBeUndefined();
  });

  test("does not mutate the input config when stripping", () => {
    const input = servers();
    gateAppRuntimeMcpServers({
      mcpServers: input,
      backendKind: "digitalocean",
      bootstrapVersion: "runner-cloud-init-v11",
      appRuntimeMcpReady: false,
    });
    expect(Object.keys(input)).toEqual(["app_runtime", "browser"]);
  });
});

describe("readAppRuntimeMcpReady", () => {
  test("true only when provider_metadata holds the strict boolean true", () => {
    expect(readAppRuntimeMcpReady({ [APP_RUNTIME_MCP_READY_KEY]: true })).toBe(true);
  });

  test("false for false / missing key / non-boolean / empty / nullish metadata", () => {
    expect(readAppRuntimeMcpReady({ [APP_RUNTIME_MCP_READY_KEY]: false })).toBe(false);
    expect(readAppRuntimeMcpReady({ [APP_RUNTIME_MCP_READY_KEY]: "true" })).toBe(false);
    expect(readAppRuntimeMcpReady({ other: 1 })).toBe(false);
    expect(readAppRuntimeMcpReady({})).toBe(false);
    expect(readAppRuntimeMcpReady(null)).toBe(false);
    expect(readAppRuntimeMcpReady(undefined)).toBe(false);
  });
});
