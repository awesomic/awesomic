/**
 * The `browser_tabs` server reaches every lane: the host Claude lane mounts it
 * in-process, and the shared sandbox mapper turns that entry into the host
 * studio-tools URL for sandboxed Claude (classic and thin), Codex, OpenCode and
 * Cursor.
 */
import { describe, expect, test } from "bun:test";
import { createBrowserTabsToolRuntime } from "@/agent/capabilities/browser-tabs-tool.ts";
import { SOMIC_BROWSER_TABS_TOOL_NAMES } from "@/agent/capabilities/browser-tabs-tool-names.ts";
import type { AgentRuntimeCapabilityConfig } from "@/agent/capabilities/runtime-config.ts";
import { inSandboxMcpServers } from "@/agent/providers/sandbox-mcp.ts";
import type { AgentSession } from "@/agent/session.ts";
import type { BrowserService } from "@/browser/service-contract.ts";
import type { PgPool } from "@/db/pool.ts";
import type { RuntimeProxyTokens } from "@/runtime/runtime-proxy-tokens.ts";
import { runtimeConfigWithBrowserTabsTool } from "../agent-runtime-tool-config.ts";

const SESSION = { id: "22222222-2222-4222-8222-222222222222", task_id: "11111111-1111-4111-8111-111111111111" };
const MESSAGE_ID = "33333333-3333-4333-8333-333333333333";

function pool(projectId: string | null | Error): PgPool {
  return {
    async query() {
      if (projectId instanceof Error) throw projectId;
      return { rows: [{ project_id: projectId }] };
    },
  } as unknown as PgPool;
}

const BASE = { provider: "claude", allowedTools: ["Read"], mcpServers: {} } as unknown as AgentRuntimeCapabilityConfig;

describe("browser_tabs mount", () => {
  test("a project chat gets the server and its nine tool names", async () => {
    const runtime = createBrowserTabsToolRuntime(pool("44444444-4444-4444-8444-444444444444"), {} as BrowserService);
    const config = await runtimeConfigWithBrowserTabsTool(BASE, runtime, SESSION as AgentSession, MESSAGE_ID);
    expect(Object.keys(config.mcpServers ?? {})).toEqual(["browser_tabs"]);
    expect(config.allowedTools).toEqual(["Read", ...SOMIC_BROWSER_TABS_TOOL_NAMES]);
  });

  test("no runtime, a chat outside a project, or a failed lookup leaves the turn without it", async () => {
    expect(await runtimeConfigWithBrowserTabsTool(BASE, undefined, SESSION as AgentSession, MESSAGE_ID)).toBe(BASE);
    for (const answer of [null, new Error("db down")]) {
      const runtime = createBrowserTabsToolRuntime(pool(answer), {} as BrowserService);
      expect(await runtimeConfigWithBrowserTabsTool(BASE, runtime, SESSION as AgentSession, MESSAGE_ID)).toBe(BASE);
    }
  });

  test("the sandbox mapper delivers it as the host studio-tools URL with the scoped token", async () => {
    const runtime = createBrowserTabsToolRuntime(pool("44444444-4444-4444-8444-444444444444"), {} as BrowserService);
    const config = await runtimeConfigWithBrowserTabsTool(BASE, runtime, SESSION as AgentSession, MESSAGE_ID);
    const mapped = inSandboxMcpServers(config.mcpServers, {
      cwd: "/vercel/sandbox/project",
      proxyBaseUrl: "https://studio.example.test",
      proxyTokens: { studioTools: "sbx_fixture_token" } as unknown as RuntimeProxyTokens,
    });
    expect(mapped.browser_tabs).toEqual({
      type: "http",
      url: "https://studio.example.test/proxy/studio-tools/browser_tabs",
      headers: { Authorization: "Bearer sbx_fixture_token" },
    });
  });
});
