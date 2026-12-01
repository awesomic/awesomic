import { afterEach, describe, expect, test } from "bun:test";
import type { AgentRuntimeCapabilityConfig } from "@/agent/capabilities/runtime-config.ts";
import type { AgentSession } from "@/agent/session.ts";
import { buildTurnToolConfig } from "@/queue/agent-runtime-tool-config.ts";
import { createWorkerBrowser } from "../composition.ts";
import { bindBrowserSealedHosts } from "../sealed-hosts.ts";
import { PROJECT_ID, USER_A } from "./browser-fakes.ts";

const VERCEL_ENV = ["VERCEL_OIDC_TOKEN", "VERCEL_TOKEN", "VERCEL_TEAM_ID", "VERCEL_PROJECT_ID"] as const;
const savedVercelEnv = Object.fromEntries(VERCEL_ENV.map((name) => [name, process.env[name]]));

afterEach(() => {
  bindBrowserSealedHosts(null);
  for (const name of VERCEL_ENV) {
    if (savedVercelEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedVercelEnv[name];
  }
});

function setVercelCredentials(configured: boolean): void {
  for (const name of VERCEL_ENV) delete process.env[name];
  if (configured) process.env.VERCEL_OIDC_TOKEN = "test-oidc";
}

/**
 * A lock pool that records each advisory lock key, then refuses it, so the
 * locked work never reaches a real VM: what matters is that it asked.
 */
function refusingLockPool() {
  const connects: number[] = [];
  const keys: unknown[] = [];
  const lockPool = {
    async connect() {
      connects.push(connects.length + 1);
      return {
        async query(sql: string, params?: unknown[]) {
          if (sql.includes("pg_advisory_xact_lock")) {
            keys.push(params?.[0]);
            throw new Error("lock refused in test");
          }
          return { rows: [] };
        },
        release() {},
      };
    },
  };
  return { lockPool: lockPool as never, connects, keys };
}

function workerBrowser(pool: unknown = { query: async () => ({ rows: [] }) }) {
  const lock = refusingLockPool();
  const browser = createWorkerBrowser({
    pool: pool as never,
    lockPool: lock.lockPool,
    projectEventBus: { publish: async () => {} } as never,
    runtimeBackendKind: async () => "vercel",
  });
  browser.runtime.bindLeases({
    openBrowser: async () => ({ handle: { name: "vm" } as never, release: async () => {} }),
  });
  return { browser, ...lock };
}

describe("createWorkerBrowser", () => {
  test("a browser start ensures the host under the project's advisory host lock", async () => {
    const { browser, connects, keys } = workerBrowser();
    const session = await browser.runtime.service.session({ projectId: PROJECT_ID, userId: USER_A, start: true });
    expect(session).toMatchObject({ state: "unavailable", reason: "start_failed" });
    expect(connects).toHaveLength(1);
    expect(keys).toEqual([`project-browser-host:${PROJECT_ID}`]);
  });

  test("a sealed-host check runs under the same lock before it looks at the VM", async () => {
    const { browser, connects, keys } = workerBrowser();
    await expect(browser.runtime.blockSealedHosts(PROJECT_ID, ["api.sealed.example.com"])).rejects.toThrow(
      "lock refused in test",
    );
    expect(connects).toHaveLength(1);
    expect(keys).toEqual([`project-browser-host:${PROJECT_ID}`]);
  });

  describe("agent tools follow the instance's Vercel sandbox credentials", () => {
    const projectPool = { query: async () => ({ rows: [{ project_id: PROJECT_ID }] }) };
    const session = { id: "22222222-2222-4222-8222-222222222222", task_id: "11111111-1111-4111-8111-111111111111" };
    const base = {
      provider: "claude",
      allowedTools: ["Read"],
      mcpServers: {},
    } as unknown as AgentRuntimeCapabilityConfig;
    const turnTools = async () => {
      const { browser } = workerBrowser(projectPool);
      const { config } = await buildTurnToolConfig(
        base,
        { browserTabs: browser.toolRuntime },
        session as AgentSession,
        "33333333-3333-4333-8333-333333333333",
        new AbortController().signal,
      );
      return { browser, config };
    };

    test("without them no browser tool is advertised to a project chat", async () => {
      setVercelCredentials(false);
      const { browser, config } = await turnTools();
      expect(browser.toolRuntime).toBeUndefined();
      expect(Object.keys(config.mcpServers ?? {})).not.toContain("browser_tabs");
      expect(config.allowedTools?.some((name) => name.includes("browser_tabs"))).toBe(false);
    });

    test("with them a project chat gets the browser_tabs server", async () => {
      setVercelCredentials(true);
      const { browser, config } = await turnTools();
      expect(browser.toolRuntime).toBeDefined();
      expect(Object.keys(config.mcpServers ?? {})).toContain("browser_tabs");
    });
  });
});
