import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  SITE_MANAGEMENT_PROXY_PREFIX,
  SITE_MANAGEMENT_TOOL_NAMES,
} from "@/agent/capabilities/site-management-broker-contract.ts";
import {
  createSiteManagementService,
  type SiteManagementOperations,
} from "@/agent/capabilities/site-management-tool.ts";
import type { SiteRow } from "@/api/routes/sites-helpers.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProjectFileSyncScope } from "@/project-files/agent-project-file-sync.ts";
import { PROJECT_FILE_ORGANIZE_TOOL_NAMES } from "@/project-files/agent-project-file-sync-contract.ts";
import { RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT } from "@/runtime/runtime-wire.ts";
import { handleProjectFilesProxy } from "../project-files.ts";
import { handleSiteManagementProxy, type SiteManagementProxyService } from "../site-management.ts";
import { STILL_COMPLETING_STATUS, settleBeforeClientGivesUp } from "../still-completing.ts";
import { configureSandboxTokenDenylist, issueSandboxToken, revokeSandboxToken } from "../tokens.ts";

const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const PROJECT_ID = "33333333-4444-4555-8666-777777777777";
const TASK_ID = "44444444-5555-4666-8777-888888888888";
const USER_ID = "55555555-6666-4777-8888-999999999999";
const TEAM_ID = "66666666-7777-4888-8999-000000000000";
const FOLDER_ID = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
/** The user message that started the turn: production tokens always carry it, and the brokers act as its author. */
const TURN_ID = "88888888-9999-4aaa-8bbb-cccccccccccc";

const scope: ProjectFileSyncScope & { projectId: string } = {
  sessionId: SESSION_ID,
  taskId: TASK_ID,
  teamId: TEAM_ID,
  projectId: PROJECT_ID,
  actorUserId: USER_ID,
  actorUserRole: "user",
  actorTeamRole: "member",
  claimedCwdPath: "/tmp/project",
};

const allowAll = { check: async () => ({ allowed: true as const, retryAfterMs: 0 }) };

function post(path: string, token: string, body: unknown): Request {
  return new Request(`https://worker.test${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("settleBeforeClientGivesUp", () => {
  test("returns work that settles inside the window", async () => {
    const outcome = await settleBeforeClientGivesUp(Promise.resolve("live"), () => {}, 1_000);
    expect(outcome).toEqual({ done: true, value: "live" });
  });

  test("rethrows a failure inside the window to the route's own error mapping", async () => {
    await expect(settleBeforeClientGivesUp(Promise.reject(new Error("refused")), () => {}, 1_000)).rejects.toThrow(
      "refused",
    );
  });

  test("past the window answers still completing and reports the late success", async () => {
    const work = deferred<string>();
    const late: unknown[] = [];
    const outcome = await settleBeforeClientGivesUp(work.promise, (error) => late.push(error), 5);
    expect(outcome.done).toBe(false);
    expect(outcome.done ? null : Number.isNaN(Date.parse(outcome.startedAt))).toBe(false);
    work.resolve("live");
    await work.promise;
    await Bun.sleep(0);
    expect(late).toEqual([null]);
  });

  test("past the window a late failure reaches the callback, not an unhandled rejection", async () => {
    const work = deferred<string>();
    const late: unknown[] = [];
    await settleBeforeClientGivesUp(work.promise, (error) => late.push(error), 5);
    work.reject(new Error("publish failed late"));
    await work.promise.catch(() => {});
    await Bun.sleep(0);
    expect(late).toHaveLength(1);
    expect(String(late[0])).toContain("publish failed late");
  });
});

describe("a slow publish answers the agent before its 60 s client gives up", () => {
  beforeEach(() => {
    configureSandboxTokenDenylist({ exists: async () => 0, get: async () => null, set: async () => "OK" } as never);
  });
  afterEach(() => configureSandboxTokenDenylist(null));

  /** The site_status payload the agent actually receives, built by the production service over a published site. */
  function realSiteStatus() {
    const publishedSite = {
      id: "site",
      project_id: PROJECT_ID,
      root_file_id: "file",
      default_hostname: "site.studio.example.test",
      primary_domain: "site.studio.example.test",
      active_publish_id: "publish",
      last_published_at: "2026-10-14T12:00:00.000Z",
      last_attempt_status: null,
      last_attempt_error: null,
    } as unknown as SiteRow;
    const operations = {
      authorizeProject: async () => "owner",
      listSites: async () => [publishedSite],
      listPages: async () => [],
      hasCustomDomain: async () => false,
    } as unknown as SiteManagementOperations;
    return createSiteManagementService({ pool: {} as PgPool, scope }, operations).siteStatus();
  }

  function siteDeps(publish: () => Promise<unknown>, calls: string[]) {
    const service: SiteManagementProxyService = {
      siteStatus: async () => ({ has_site: true }),
      addOrUpdatePage: async () => ({ ok: true }),
      setPageSource: async () => ({ ok: true }),
      setSiteAccess: async () => ({ ok: true }),
      renameSiteLink: async () => ({ ok: true }),
      publishSite: async () => {
        calls.push("publish:start");
        const result = await publish();
        calls.push("publish:done");
        return result;
      },
    };
    return {
      pool: {} as PgPool,
      loadScope: async () => scope,
      createService: () => service,
      rateLimiter: allowAll,
      stillCompletingAfterMs: 20,
    };
  }

  test("a publish still running at the window answers 202 still_completing and keeps publishing", async () => {
    const calls: string[] = [];
    const publish = deferred<unknown>();
    const token = issueSandboxToken("site-slow", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    try {
      const response = await handleSiteManagementProxy(
        post(SITE_MANAGEMENT_PROXY_PREFIX, token, { action: SITE_MANAGEMENT_TOOL_NAMES.publish, publish_root: "out" }),
        siteDeps(() => publish.promise, calls),
      );
      expect(response.status).toBe(202);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body.status).toBe(STILL_COMPLETING_STATUS);
      expect(body.action).toBe(SITE_MANAGEMENT_TOOL_NAMES.publish);
      expect("error" in body).toBe(false);
      expect(String(body.message)).toContain(SITE_MANAGEMENT_TOOL_NAMES.status);
      // Every `site.<field>` the guidance tells the agent to read must exist where the real site_status puts it:
      // a field named at the wrong level is one the agent never finds, so it publishes again.
      const named = [...String(body.message).matchAll(/\bsite\.(\w+)/g)].map((match) => match[1] ?? "");
      expect(named).toEqual(["last_published_at", "last_publish_failure"]);
      const status = await realSiteStatus();
      for (const field of named) {
        expect(status.site).toHaveProperty(field);
        expect(status).not.toHaveProperty(field);
      }
      expect(calls).toEqual(["publish:start"]);
      publish.resolve({ status: "published" });
      await publish.promise;
      await Bun.sleep(0);
      expect(calls).toEqual(["publish:start", "publish:done"]);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("a publish that finishes inside the window answers its receipt as before", async () => {
    const token = issueSandboxToken("site-fast", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    try {
      const response = await handleSiteManagementProxy(
        post(SITE_MANAGEMENT_PROXY_PREFIX, token, { action: SITE_MANAGEMENT_TOOL_NAMES.publish }),
        siteDeps(async () => ({ status: "published" }), []),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "published" });
    } finally {
      revokeSandboxToken(token);
    }
  });
});

describe("a slow folder delete or restore answers the agent before its 60 s client gives up", () => {
  // One row answers every scope query: the chat's task, the turn's user
  // message, and its author's roles.
  const scopePool = {
    query: async () => ({
      rows: [
        {
          session_id: SESSION_ID,
          task_id: TASK_ID,
          team_id: TEAM_ID,
          project_id: PROJECT_ID,
          cwd_path: "/tmp/project",
          id: TURN_ID,
          role: "user",
          message_type: "message",
          content: { type: "message", role: "user", author: { id: USER_ID } },
          user_role: "user",
          team_role: "member",
          external: false,
        },
      ],
    }),
  } as unknown as PgPool;

  const folderChanges = [
    { action: PROJECT_FILE_ORGANIZE_TOOL_NAMES.deleteFolder, request: { fingerprint: "a".repeat(64) } },
    {
      action: PROJECT_FILE_ORGANIZE_TOOL_NAMES.restoreFolder,
      request: { expected_deleted_at: "2026-10-14T12:00:00.000Z" },
    },
  ];

  test.each(folderChanges)("$action still running at the window answers 202 still_completing and keeps going", async ({
    action,
    request,
  }) => {
    const change = deferred<unknown>();
    const calls: string[] = [];
    const slowly = (name: string) => async () => {
      calls.push(`${name}:start`);
      const result = await change.promise;
      calls.push(`${name}:done`);
      return result as never;
    };
    const token = issueSandboxToken(`files-slow-${action}`, SESSION_ID, undefined, TURN_ID);
    try {
      const response = await handleProjectFilesProxy(
        post("/proxy/project-files", token, { action, folder_id: FOLDER_ID, ...request }),
        {
          pool: scopePool,
          rateLimiter: allowAll,
          stillCompletingAfterMs: 20,
          folderTree: { delete: slowly("delete"), restore: slowly("restore") },
        },
      );
      const name = action === PROJECT_FILE_ORGANIZE_TOOL_NAMES.deleteFolder ? "delete" : "restore";
      expect(response.status).toBe(202);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body.status).toBe(STILL_COMPLETING_STATUS);
      expect(body.action).toBe(action);
      expect("error" in body).toBe(false);
      expect(String(body.message)).toContain(PROJECT_FILE_ORGANIZE_TOOL_NAMES.listTree);
      expect(calls).toEqual([`${name}:start`]);
      change.resolve({ ok: true });
      await change.promise;
      await Bun.sleep(0);
      expect(calls).toEqual([`${name}:start`, `${name}:done`]);
    } finally {
      revokeSandboxToken(token);
    }
  });
});
