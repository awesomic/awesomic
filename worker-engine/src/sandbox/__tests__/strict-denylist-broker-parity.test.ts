import { afterEach, describe, expect, test } from "bun:test";
import type { AgentSession, AgentSessionStore } from "@/agent/session.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProjectFileSyncScope } from "@/project-files/agent-project-file-sync.ts";
import type { VerifyRuntimeTokenResult } from "@/runtime/runtime-token-store.ts";
import {
  RUNTIME_TOKEN_AUDIENCE_APP_RUNTIME,
  RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT,
  runtimeProxySessionHeaders,
} from "@/runtime/runtime-wire.ts";
import { type AppRuntimeProxyDeps, handleAppRuntimeProxy } from "../proxy/app-runtime.ts";
import { handleSiteManagementProxy, type SiteManagementProxyDeps } from "../proxy/site-management.ts";
import { handleStudioToolsProxy, type StudioToolsProxyDeps } from "../proxy/studio-tools.ts";
import {
  configureSandboxTokenDenylist,
  issueSandboxToken,
  revokeSandboxToken,
  SANDBOX_TOKEN_AUDIENCE_STUDIO_TOOLS,
} from "../proxy/tokens.ts";

/**
 * app-runtime, site-management, and studio-tools are the brokers that consult the
 * STRICT (throwing) denylist read; `sandbox/lifecycle.ts` globally denylists their
 * tokens before a Vercel chat sandbox is released. All three must answer a denylist
 * fault identically: fail closed, as a retryable 503 rather than a generic 500. The
 * read-shaped brokers deliberately fail OPEN through `isSandboxTokenRevoked` and are
 * out of scope here.
 */

const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const PROJECT_ID = "99999999-8888-4777-8666-555555555555";
const TURN_ID = "11111111-2222-4333-8444-555555555555";
const SANDBOX_NAME = "chat-task-1";

const THROWING_DENYLIST = {
  exists: async () => Promise.reject(new Error("redis internal detail")),
  get: async () => null,
  set: async () => "OK",
} as never;
const REVOKING_DENYLIST = { exists: async () => 1, get: async () => null, set: async () => "OK" } as never;

type StrictBroker = {
  readonly name: string;
  /** The token the call authenticates with, revoked after each case. */
  issue(): string;
  /** Drives the broker past signature/scope checks to the strict denylist read. */
  call(token: string, dispatched: string[]): Promise<Response>;
};

function appRuntimeDeps(dispatched: string[]): AppRuntimeProxyDeps {
  return {
    pool: {} as AppRuntimeProxyDeps["pool"],
    store: {
      async getById(id: string) {
        return id === SESSION_ID ? ({ id: SESSION_ID, task_id: "task-1" } as unknown as AgentSession) : null;
      },
    } as unknown as AgentSessionStore,
    runtimeDeps: {},
    verifyRuntimeToken: async (): Promise<VerifyRuntimeTokenResult> => ({
      ok: true,
      tokenId: "tok-1",
      serverId: PROJECT_ID,
      teamId: "team-1",
      projectId: null,
      sessionId: SESSION_ID,
    }),
    rateLimiter: { check: async () => ({ allowed: true, retryAfterMs: 0 }) },
    resolveProjectScope: async () => ({ sessionProjectId: PROJECT_ID, serverProjectId: PROJECT_ID }),
    verifySandboxAppScope: async () => true,
    createHandlers: () =>
      ({
        start: async () => {
          dispatched.push("app-runtime:start");
          return { content: [{ type: "text" as const, text: "{}" }] };
        },
      }) as never,
  };
}

function siteManagementDeps(dispatched: string[]): SiteManagementProxyDeps {
  const scope: ProjectFileSyncScope & { projectId: string } = {
    sessionId: SESSION_ID,
    taskId: "44444444-5555-4666-8777-888888888888",
    teamId: "66666666-7777-4888-8999-000000000000",
    projectId: PROJECT_ID,
    actorUserId: "55555555-6666-4777-8888-999999999999",
    actorUserRole: "user",
    actorTeamRole: "member",
    claimedCwdPath: "/tmp/project",
  };
  return {
    pool: {} as PgPool,
    loadScope: async () => scope,
    rateLimiter: { check: async () => ({ allowed: true as const, retryAfterMs: 0 }) },
    createService: () =>
      ({
        siteStatus: async () => {
          dispatched.push("site-management:site_status");
          return { has_site: false };
        },
        addOrUpdatePage: async () => ({}),
        setPageSource: async () => ({}),
        publishSite: async () => ({}),
      }) as never,
  };
}

function studioToolsDeps(dispatched: string[]): StudioToolsProxyDeps {
  return {
    pool: {} as PgPool,
    store: {
      async getById() {
        dispatched.push("studio-tools:session");
        return null;
      },
      async getOrCreate() {
        throw new Error("not used");
      },
    } as unknown as StudioToolsProxyDeps["store"],
    rateLimiter: { check: async () => ({ allowed: true as const, retryAfterMs: 0 }) },
  };
}

const STRICT_BROKERS: readonly StrictBroker[] = [
  {
    name: "app-runtime",
    issue: () => issueSandboxToken(SANDBOX_NAME, SESSION_ID, RUNTIME_TOKEN_AUDIENCE_APP_RUNTIME, "turn-1"),
    call(token, dispatched) {
      return handleAppRuntimeProxy(
        new Request("https://worker.example.com/proxy/app-runtime", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            ...runtimeProxySessionHeaders(SESSION_ID),
          },
          body: JSON.stringify({ op: "start" }),
        }),
        appRuntimeDeps(dispatched),
      );
    },
  },
  {
    name: "site-management",
    issue: () => issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID),
    call(token, dispatched) {
      return handleSiteManagementProxy(
        new Request("https://worker.test/proxy/site-management", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            ...runtimeProxySessionHeaders(SESSION_ID),
          },
          body: JSON.stringify({ action: "site_status" }),
        }),
        siteManagementDeps(dispatched),
      );
    },
  },
  {
    name: "studio-tools",
    issue: () => issueSandboxToken(SANDBOX_NAME, SESSION_ID, SANDBOX_TOKEN_AUDIENCE_STUDIO_TOOLS, TURN_ID),
    call(token, dispatched) {
      return handleStudioToolsProxy(
        new Request("https://worker.test/proxy/studio-tools/skills", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
        studioToolsDeps(dispatched),
      );
    },
  },
];

describe("strict-denylist broker parity", () => {
  afterEach(() => {
    configureSandboxTokenDenylist(null);
  });

  for (const broker of STRICT_BROKERS) {
    test(`${broker.name} answers 503, not 500, when the strict denylist read throws`, async () => {
      const token = broker.issue();
      const dispatched: string[] = [];
      configureSandboxTokenDenylist(THROWING_DENYLIST);
      try {
        const response = await broker.call(token, dispatched);
        // 503 tells the caller "temporarily unavailable, retry"; 500 would both lie
        // to the caller and land in the broker 5xx metric as a real server fault.
        expect(response.status).toBe(503);
        // Still fails CLOSED: no work is dispatched behind an unreadable denylist.
        expect(dispatched).toEqual([]);
      } finally {
        configureSandboxTokenDenylist(null);
        revokeSandboxToken(token);
      }
    });

    test(`${broker.name} still answers 401 for a genuinely revoked token`, async () => {
      const token = broker.issue();
      const dispatched: string[] = [];
      configureSandboxTokenDenylist(REVOKING_DENYLIST);
      try {
        const response = await broker.call(token, dispatched);
        expect(response.status).toBe(401);
        expect(dispatched).toEqual([]);
      } finally {
        configureSandboxTokenDenylist(null);
        revokeSandboxToken(token);
      }
    });
  }
});
