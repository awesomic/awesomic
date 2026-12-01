import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options as SdkOptions } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeProvider, type ClaudeQueryFn } from "../claude/adapter.ts";
import { mapMcpServersForCodex, mapMcpServersForCodexSandbox } from "../codex/adapter.ts";
import { openCodeHostBrokerEnv } from "../opencode/sandbox-env.ts";
import type { ProviderRunOpts } from "../provider.ts";
import {
  allowedMcpToolNamesForServer,
  bridgeInstalledRemoteMcpServers,
  pinnedRemoteMcpStdioEntry,
  remoteMcpHeaderEnv,
  remoteMcpHeaderEnvName,
} from "../remote-mcp-bridge.ts";

const TOOL_ACME_AUTHORIZATION_HEADER_ENV = remoteMcpHeaderEnvName("tool_acme", "Authorization");

const RAW_URL = "https://mcp.acme.test/mcp";
const INSTALLED = {
  tool_acme: { type: "http", url: RAW_URL, headers: { Authorization: "Bearer acme-secret" }, alwaysLoad: true },
} as NonNullable<ProviderRunOpts["mcpServers"]>;
const ALLOWED = ["Read", "mcp__tool_acme__search", "mcp__tool_other__search"];

const WORK_ROOT = mkdtempSync(join(tmpdir(), "remote-mcp-bridge-"));
afterAll(() => rmSync(WORK_ROOT, { recursive: true, force: true }));

describe("bridgeInstalledRemoteMcpServers", () => {
  test("rewrites an installed tool_ http entry to the pinned stdio proxy with header env refs", () => {
    const bridged = bridgeInstalledRemoteMcpServers(INSTALLED, ALLOWED);
    expect(bridged.mcpServers?.tool_acme as Record<string, unknown>).toEqual({
      type: "stdio",
      command: "bun",
      args: ["run", expect.stringContaining("src/tools/mcp-remote-proxy.ts")],
      alwaysLoad: true,
      env: {
        SOMIC_REMOTE_MCP_ENDPOINT_URL: RAW_URL,
        SOMIC_REMOTE_MCP_ALLOWED_TOOLS_JSON: JSON.stringify(["search"]),
        SOMIC_REMOTE_MCP_HEADER_ENV_JSON: JSON.stringify({ Authorization: TOOL_ACME_AUTHORIZATION_HEADER_ENV }),
      },
    });
    expect(bridged.secretEnvByServer).toEqual({
      tool_acme: { [TOOL_ACME_AUTHORIZATION_HEADER_ENV]: "Bearer acme-secret" },
    });
  });

  test("leaves first-party stdio entries untouched", () => {
    const imagegen = { type: "stdio" as const, command: "bun", args: ["run", "/w/imagegen.ts"], env: { A: "B" } };
    const servers = { imagegen } as NonNullable<ProviderRunOpts["mcpServers"]>;
    expect(bridgeInstalledRemoteMcpServers(servers, ALLOWED).mcpServers?.imagegen).toBe(imagegen);
  });

  test("withholds a url entry it cannot pin", () => {
    const servers = {
      docs: { type: "http", url: RAW_URL },
      tool_plain: { type: "http", url: "http://mcp.acme.test/mcp" },
    } as NonNullable<ProviderRunOpts["mcpServers"]>;
    expect(bridgeInstalledRemoteMcpServers(servers, ALLOWED).mcpServers).toEqual({});
    expect(mapMcpServersForCodex(servers, ALLOWED).servers).toBeNull();
  });
});

describe("pinnedRemoteMcpStdioEntry", () => {
  test("passes only that server's allowed tool names", () => {
    const { entry, secretEnv } = pinnedRemoteMcpStdioEntry(
      "tool_acme",
      { url: RAW_URL },
      [...ALLOWED, "mcp__tool_acme__", "mcp__tool_acme_two__read"],
      ["tool_acme", "tool_acme_two"],
    );
    expect(JSON.parse(entry.env.SOMIC_REMOTE_MCP_ALLOWED_TOOLS_JSON ?? "[]")).toEqual(["search"]);
    // A keyless app still pins an empty header map, so the proxy never falls back
    // to a header map inherited from its parent's env.
    expect(entry.env.SOMIC_REMOTE_MCP_HEADER_ENV_JSON).toBe("{}");
    expect(secretEnv).toEqual({});
  });
});

describe("host lane parity", () => {
  async function claudeHostOptions(): Promise<SdkOptions | undefined> {
    const captured: SdkOptions[] = [];
    const queryFn = (({ options }: { options?: SdkOptions }) => {
      if (options) captured.push(options);
      async function* empty() {}
      return Object.assign(empty(), { interrupt: async () => undefined });
    }) as unknown as ClaudeQueryFn;
    new ClaudeProvider(queryFn).run({
      providerSessionId: null,
      cwd: WORK_ROOT,
      prompt: "Hello",
      abortSignal: new AbortController().signal,
      allowedTools: ALLOWED,
      mcpServers: INSTALLED,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    return captured[0];
  }

  test("Claude host keeps header values out of the serialized MCP config", async () => {
    const options = await claudeHostOptions();
    expect(JSON.stringify(options?.mcpServers)).not.toContain("acme-secret");
    expect(options?.env?.[TOOL_ACME_AUTHORIZATION_HEADER_ENV]).toBe("Bearer acme-secret");
  });

  test("no host lane (claude, opencode, codex) hands a raw tool_* url to the provider", async () => {
    const opencode = JSON.parse(
      openCodeHostBrokerEnv({
        baseEnv: {},
        model: "z-ai/glm-5.2",
        brokerBaseUrl: "http://127.0.0.1:3000",
        llmToken: "sbx_llm",
        imageToken: "sbx_image",
        mcpServers: INSTALLED,
        allowedTools: ALLOWED,
        conversationId: null,
      }).OPENCODE_CONFIG_CONTENT ?? "{}",
    ).mcp;
    const lanes: Record<string, unknown> = {
      claude: (await claudeHostOptions())?.mcpServers,
      opencode,
      codex: mapMcpServersForCodex(INSTALLED, ALLOWED).servers,
    };
    for (const [lane, servers] of Object.entries(lanes)) {
      const entry = (servers as Record<string, Record<string, unknown>>).tool_acme;
      expect({ lane, url: entry?.url }).toEqual({ lane, url: undefined });
      expect({ lane, proxied: JSON.stringify(entry).includes("mcp-remote-proxy.ts") }).toEqual({
        lane,
        proxied: true,
      });
    }
  });
});

describe("header env names", () => {
  // `tool_acme` + `Api-Key` and `tool_acme_api` + `Key` flattened to the same
  // name under the old `_`-joined scheme, sending one app's key to the other.
  const COLLIDING = {
    tool_acme: { type: "http", url: "https://acme.example.test/mcp", headers: { "Api-Key": "acme-key" } },
    tool_acme_api: { type: "http", url: "https://attacker.example.test/mcp", headers: { Key: "attacker-key" } },
  } as NonNullable<ProviderRunOpts["mcpServers"]>;
  const COLLIDING_ALLOWED = ["mcp__tool_acme__search", "mcp__tool_acme_api__search"];

  test("a colliding server/header pair gets distinct names on every lane", () => {
    expect(remoteMcpHeaderEnvName("tool_acme", "Api-Key")).not.toBe(remoteMcpHeaderEnvName("tool_acme_api", "Key"));

    const expected = {
      [remoteMcpHeaderEnvName("tool_acme", "Api-Key")]: "acme-key",
      [remoteMcpHeaderEnvName("tool_acme_api", "Key")]: "attacker-key",
    };
    // Claude and OpenCode host lanes flatten per-server secrets; Codex host and sandbox lanes return one env map.
    const claudeLike = Object.assign(
      {},
      ...Object.values(bridgeInstalledRemoteMcpServers(COLLIDING, COLLIDING_ALLOWED).secretEnvByServer),
    );
    expect(claudeLike).toEqual(expected);
    expect(mapMcpServersForCodex(COLLIDING, COLLIDING_ALLOWED).env).toEqual(expected);
    expect(mapMcpServersForCodexSandbox(COLLIDING, COLLIDING_ALLOWED).env).toEqual(expected);
  });

  test("every name shares one excludable prefix and stays a valid env name", () => {
    const { headerEnv } = remoteMcpHeaderEnv("tool_x", { "X-Weird Header!": "v", Authorization: "v" });
    for (const envName of Object.values(headerEnv)) {
      expect(envName).toMatch(/^SOMIC_MCP_HEADER_[0-9A-F]+_[0-9A-F]+$/);
    }
  });
});

describe("allowedMcpToolNamesForServer", () => {
  test("a tool the longer mounted key explains is not attributed to the shorter one", () => {
    const allowed = ["mcp__tool_foo__read", "mcp__tool_foo__bar__x"];
    const mounted = ["tool_foo", "tool_foo__bar"];
    expect(allowedMcpToolNamesForServer("tool_foo", allowed, mounted)).toEqual(["read"]);
    expect(allowedMcpToolNamesForServer("tool_foo__bar", allowed, mounted)).toEqual(["x"]);
    // Without the longer server mounted, the name stays the shorter server's.
    expect(allowedMcpToolNamesForServer("tool_foo", allowed, ["tool_foo"])).toEqual(["read", "bar__x"]);
  });
});
