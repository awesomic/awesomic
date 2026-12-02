/**
 * The builder is only trustworthy if every fact it asserts is still tied to the
 * thing it claims to describe. These tests are the ties: they fail when a
 * server is renamed, when a credential stops reaching a provider, or when the
 * catalog starts demanding a capability the runtime class no longer offers —
 * each of which would otherwise turn an asserted fact into a fabricated one.
 */

import { describe, expect, test } from "bun:test";
import { CAPABILITY_ROWS } from "@/agent/model-capabilities/catalog.ts";
import type { RuntimeKind, ToolCapability } from "@/agent/model-capabilities/types.ts";
import { replaceStoredServerProviderKeys } from "@/shared/server-provider-keys.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";
import { KNOWN_MCP_SERVERS } from "../capabilities/runtime-config.ts";
import { SOMIC_SCHEDULE_MCP_SERVER } from "../capabilities/schedule-tool.ts";
import { agentProcessEnv } from "../providers/agent-env.ts";
import {
  acquiredRuntimeRouteFacts,
  providerAuthAvailable,
  providerCredentialEnvKeys,
  providerEnabled,
  runtimeClassFilesystemAuthority,
  runtimeClassTools,
  TOOL_CAPABILITY_MCP_SERVER,
} from "../route-facts.ts";

const PROVIDERS: readonly AgentProviderId[] = ["claude", "codex", "opencode", "cursor"];

describe("tool capability → MCP server mapping", () => {
  test("every capability names a server Studio actually runs", () => {
    // `schedule` is injected by the worker rather than listed in
    // MCP_SERVER_SCRIPTS, so it is checked against its own exported constant.
    const known = new Set<string>([...KNOWN_MCP_SERVERS, SOMIC_SCHEDULE_MCP_SERVER]);
    for (const [capability, server] of Object.entries(TOOL_CAPABILITY_MCP_SERVER)) {
      expect(known.has(server), `${capability} → ${server}`).toBe(true);
    }
  });

  test("no two capabilities claim the same server", () => {
    const servers = Object.values(TOOL_CAPABILITY_MCP_SERVER);
    expect(new Set(servers).size).toBe(servers.length);
  });
});

describe("provider credentials", () => {
  test("each named credential key is one the provider's subprocess actually receives", () => {
    // opencode is the documented exception: it authenticates to OpenRouter
    // through OPENCODE_CONFIG_CONTENT / the host broker, never as a forwarded
    // env var, so `agentProcessEnv` deliberately does not carry its key.
    for (const provider of PROVIDERS.filter((p) => p !== "opencode")) {
      for (const key of providerCredentialEnvKeys(provider)) {
        const forwarded = agentProcessEnv({ [key]: "value" }, provider);
        expect(forwarded[key], `${provider} should forward ${key}`).toBe("value");
      }
    }
  });

  test("a key saved in Settings counts for the provider it powers, and only that one", () => {
    replaceStoredServerProviderKeys({ anthropic: "stored-anthropic-synthetic" });
    try {
      expect(providerAuthAvailable("claude", {})).toBe(true);
      expect(providerAuthAvailable("codex", {})).toBe(false);
      expect(providerAuthAvailable("opencode", {})).toBe(false);
      replaceStoredServerProviderKeys({ openai: "stored-openai-synthetic" });
      expect(providerAuthAvailable("codex", {})).toBe(true);
      expect(providerAuthAvailable("claude", {})).toBe(false);
      replaceStoredServerProviderKeys({ openrouter: "stored-openrouter-synthetic" });
      expect(providerAuthAvailable("opencode", {})).toBe(true);
      expect(providerAuthAvailable("cursor", {})).toBe(false);
      // The other credential env vars keep counting exactly as before.
      expect(providerAuthAvailable("claude", { CLAUDE_CODE_OAUTH_TOKEN: "oauth" })).toBe(true);
      expect(providerAuthAvailable("codex", { CODEX_API_KEY: "codex" })).toBe(true);
    } finally {
      replaceStoredServerProviderKeys({});
    }
  });

  test("auth availability reads presence only, and an empty value is not a credential", () => {
    expect(providerAuthAvailable("claude", { ANTHROPIC_API_KEY: "sk-live" })).toBe(true);
    expect(providerAuthAvailable("claude", { ANTHROPIC_API_KEY: "" })).toBe(false);
    expect(providerAuthAvailable("claude", {})).toBe(false);
    // Any one of the provider's accepted credentials is enough.
    expect(providerAuthAvailable("claude", { CLAUDE_CODE_OAUTH_TOKEN: "tok" })).toBe(true);
    expect(providerAuthAvailable("cursor", { ANTHROPIC_API_KEY: "sk-live" })).toBe(false);
  });
});

describe("provider enablement", () => {
  test("cursor is gated by its env switch and the native providers have none to read", () => {
    const previous = process.env.CURSOR_PROVIDER_ENABLED;
    try {
      process.env.CURSOR_PROVIDER_ENABLED = "false";
      expect(providerEnabled("cursor")).toBe(false);
      process.env.CURSOR_PROVIDER_ENABLED = "true";
      expect(providerEnabled("cursor")).toBe(true);
      for (const provider of PROVIDERS.filter((p) => p !== "cursor")) {
        expect(providerEnabled(provider)).toBe(true);
      }
    } finally {
      if (previous === undefined) delete process.env.CURSOR_PROVIDER_ENABLED;
      else process.env.CURSOR_PROVIDER_ENABLED = previous;
    }
  });
});

describe("runtime class facts", () => {
  /**
   * The catalog states what a route NEEDS; `runtimeClassTools` states what a
   * runtime OFFERS. They are written independently on purpose — this is the
   * test that catches them diverging, instead of a decision being admitted at
   * creation for a capability nothing supplies.
   */
  test("the offered tools still cover every selectable row's requirements", () => {
    for (const row of CAPABILITY_ROWS.filter((candidate) => candidate.selectable)) {
      const runtime: RuntimeKind = row.requiresIsolatedRuntime ? "isolated_sandbox" : "host";
      const offered = new Set<ToolCapability>(runtimeClassTools(row.provider, runtime));
      for (const tool of row.tools) {
        expect(offered.has(tool), `${row.id} needs ${tool} on ${runtime}`).toBe(true);
      }
    }
  });

  test("Cursor carries no Studio MCP and no filesystem authority on an unconfined host", () => {
    expect(runtimeClassTools("cursor", "host")).toEqual([]);
    expect(runtimeClassFilesystemAuthority("cursor", "host")).toBe(false);
    expect(runtimeClassFilesystemAuthority("cursor", "isolated_sandbox")).toBe(true);
  });

  test("native providers carry Studio's derived policy on either runtime", () => {
    for (const provider of PROVIDERS.filter((p) => p !== "cursor")) {
      expect(runtimeClassFilesystemAuthority(provider, "host")).toBe(true);
      expect(runtimeClassFilesystemAuthority(provider, "isolated_sandbox")).toBe(true);
    }
  });
});

describe("acquired runtime facts", () => {
  const env = { ANTHROPIC_API_KEY: "sk-live" };

  test("tools are read from the servers the turn will really receive", () => {
    const facts = acquiredRuntimeRouteFacts({
      provider: "claude",
      sandboxAcquired: false,
      filesystemPolicyCarried: true,
      deliveredMcpServers: ["project_files", "browser", "studio_docs"],
      env,
    });
    expect(facts.availableTools).toEqual(["workspace_files", "browser_mcp", "studio_docs_mcp"]);
    // Nothing is inferred from the provider: a server that was not delivered
    // does not appear, which is what lets revalidation catch a short instance.
    expect(facts.availableTools).not.toContain("quality_mcp");
  });

  test("runtime and filesystem authority describe the instance, not the class", () => {
    const host = acquiredRuntimeRouteFacts({
      provider: "claude",
      sandboxAcquired: false,
      filesystemPolicyCarried: false,
      deliveredMcpServers: [],
      env,
    });
    expect(host.runtime).toBe("host");
    // The class says a native provider always carries authority; the instance
    // says this turn has no policy. The instance wins here.
    expect(runtimeClassFilesystemAuthority("claude", "host")).toBe(true);
    expect(host.filesystemAuthority).toBe(false);

    expect(
      acquiredRuntimeRouteFacts({
        provider: "claude",
        sandboxAcquired: true,
        filesystemPolicyCarried: true,
        deliveredMcpServers: [],
        env,
      }).runtime,
    ).toBe("isolated_sandbox");
  });
});
