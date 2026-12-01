import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  GATED_SITE_MANAGEMENT_ACTIONS,
  SITE_MANAGEMENT_PROXY_PREFIX,
} from "@/agent/capabilities/site-management-broker-contract.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProjectFileSyncScope } from "@/project-files/agent-project-file-sync.ts";
import type { ProjectAccessRole } from "@/projects/collaboration.ts";
import {
  RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION,
  RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT,
  runtimeProxySessionHeaders,
  runtimeServerName,
} from "@/runtime/runtime-wire.ts";
import type { BrokerRequestIdentity } from "@/sandbox/proxy/broker-request-log.ts";
import { DatabaseError, ValidationError, WorkerError } from "@/shared/errors.ts";
import { getSandboxMetrics } from "../metrics.ts";
import { handleSiteManagementProxy, type SiteManagementProxyService } from "../proxy/site-management.ts";
import { configureSandboxTokenDenylist, issueSandboxToken, revokeSandboxToken } from "../proxy/tokens.ts";
import { WORKSPACE_FILE_READ_TIMED_OUT_CODE } from "../site-management-workspace-projector.ts";

const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const FOREIGN_ID = "22222222-3333-4444-8555-666666666666";
const PROJECT_ID = "33333333-4444-4555-8666-777777777777";
const TASK_ID = "44444444-5555-4666-8777-888888888888";
const USER_ID = "55555555-6666-4777-8888-999999999999";
const TEAM_ID = "66666666-7777-4888-8999-000000000000";
/** The user message of the turn; site changes are made as its author. */
const TURN_ID = "77777777-8888-4999-8aaa-cccccccccccc";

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

function request(token: string | null, body: unknown, sessionId = SESSION_ID): Request {
  return new Request(`https://worker.test${SITE_MANAGEMENT_PROXY_PREFIX}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...runtimeProxySessionHeaders(sessionId),
    },
    body: JSON.stringify(body),
  });
}

function fakeService(calls: string[]): SiteManagementProxyService {
  return {
    siteStatus: async () => {
      calls.push("site_status");
      return { has_site: false };
    },
    addOrUpdatePage: async (input) => {
      calls.push(`add:${input.filePath}`);
      return { ok: true };
    },
    setPageSource: async (input) => {
      calls.push(`set:${input.filePath}`);
      return { ok: true };
    },
    publishSite: async (input = {}) => {
      calls.push(`publish:${Object.hasOwn(input, "publishRoot") ? String(input.publishRoot) : "omitted"}`);
      return { status: "published" };
    },
    setSiteAccess: async (input) => {
      calls.push(`access:${input.access}`);
      return { platform_access: input.access };
    },
    renameSiteLink: async (input) => {
      calls.push(`rename:${input.slug}`);
      return { link: `https://${input.slug}.sites.example.test` };
    },
  };
}

function deps(calls: string[] = []) {
  return {
    pool: {} as PgPool,
    loadScope: async (_pool: PgPool, input: { sessionId: string; messageId: string }) => {
      calls.push(`scope:${input.sessionId}:${input.messageId}`);
      return scope;
    },
    createService: (_deps: { pool: PgPool; scope: ProjectFileSyncScope & { projectId: string } }) => {
      calls.push(`authority:${_deps.scope.taskId}:${_deps.scope.projectId}:${_deps.scope.actorUserId}`);
      return fakeService(calls);
    },
    rateLimiter: { check: async () => ({ allowed: true as const, retryAfterMs: 0 }) },
  };
}

describe("site-management sandbox broker", () => {
  beforeEach(() => {
    configureSandboxTokenDenylist({ exists: async () => 0, get: async () => null, set: async () => "OK" } as never);
  });

  afterEach(() => {
    configureSandboxTokenDenylist(null);
  });

  test("derives task, project, and actor only from the session-bound token", async () => {
    const calls: string[] = [];
    const token = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    try {
      const response = await handleSiteManagementProxy(request(token, { action: "site_status" }), deps(calls));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ has_site: false });
      expect(calls).toEqual([
        `scope:${SESSION_ID}:${TURN_ID}`,
        `authority:${TASK_ID}:${PROJECT_ID}:${USER_ID}`,
        "site_status",
      ]);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("reports the parsed action and token-derived ids to the request log only once the token is verified", async () => {
    const identified: BrokerRequestIdentity[] = [];
    const identifyRequest = (identity: BrokerRequestIdentity) => identified.push(identity);
    const token = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    try {
      const anonymous = await handleSiteManagementProxy(request(null, { action: "publish_site" }), {
        ...deps(),
        identifyRequest,
      });
      const forged = await handleSiteManagementProxy(request("sbx_forged", { action: "publish_site" }), {
        ...deps(),
        identifyRequest,
      });
      expect([anonymous.status, forged.status]).toEqual([401, 401]);
      expect(identified).toEqual([]);

      const verified = await handleSiteManagementProxy(request(token, { action: "site_status" }), {
        ...deps(),
        identifyRequest,
      });
      expect(verified.status).toBe(200);
      expect(identified).toEqual([
        { action: "site_status", sessionId: SESSION_ID, turnId: TURN_ID, sandbox: "site-management" },
      ]);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("a token without a signed turn has no one to make site changes as", async () => {
    const calls: string[] = [];
    const token = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT);
    try {
      const response = await handleSiteManagementProxy(request(token, { action: "site_status" }), deps(calls));
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: "SITE_MANAGEMENT_TURN_SCOPE_REQUIRED" });
      expect(calls).toEqual([]);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("service rechecks a token-derived actor downgrade and keeps viewer status honest", async () => {
    let role: ProjectAccessRole = "editor";
    let teamMember = true;
    const permissionPool = {
      query: async (sql: string) => {
        if (sql.includes("FROM projects")) {
          return {
            rows: [
              {
                team_id: TEAM_ID,
                status: "active",
                visibility: "team",
                default_access: "edit",
                created_by: FOREIGN_ID,
              },
            ],
          };
        }
        if (sql.includes("FROM project_collaborators")) return { rows: role === "none" ? [] : [{ role }] };
        if (sql.includes("SELECT EXISTS") && sql.includes("FROM tasks")) return { rows: [{ exists: true }] };
        if (sql.includes("FROM sites s")) {
          return {
            rows: [
              {
                id: "site",
                project_id: PROJECT_ID,
                root_file_id: FOREIGN_ID,
                name: "Site",
                slug: "site",
                description: null,
                status: "published",
                homepage_path: "/",
                search_indexing: true,
                active_publish_id: "publish",
                created_by: FOREIGN_ID,
                created_at: "now",
                updated_at: "now",
                default_hostname: "site.studio.example.test",
                primary_domain: "site.studio.example.test",
                page_count: 0,
                domain_count: 1,
                last_published_at: "now",
              },
            ],
          };
        }
        if (sql.includes("FROM site_pages")) return { rows: [] };
        if (sql.includes("SELECT EXISTS")) return { rows: [{ present: false }] };
        return { rows: [] };
      },
    } as unknown as PgPool;
    const token = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    const actualDeps = {
      pool: permissionPool,
      loadScope: async () => ({ ...scope, actorTeamRole: teamMember ? "member" : null }),
      rateLimiter: { check: async () => ({ allowed: true as const, retryAfterMs: 0 }) },
    };
    try {
      const editable = await handleSiteManagementProxy(request(token, { action: "site_status" }), actualDeps);
      expect(editable.status).toBe(200);
      expect(await editable.json()).toMatchObject({ site: { current_user_can_publish: true } });

      role = "viewer";
      const viewer = await handleSiteManagementProxy(request(token, { action: "site_status" }), actualDeps);
      expect(viewer.status).toBe(200);
      expect(await viewer.json()).toMatchObject({ site: { current_user_can_publish: false } });
      const denied = await handleSiteManagementProxy(request(token, { action: "publish_site" }), actualDeps);
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ code: "FORBIDDEN", statusCode: 403 });

      role = "none";
      teamMember = false;
      const revoked = await handleSiteManagementProxy(request(token, { action: "publish_site" }), actualDeps);
      expect(revoked.status).toBe(403);
      expect(await revoked.json()).toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
    } finally {
      revokeSandboxToken(token);
    }
  });

  test.each([
    "task_id",
    "session_id",
    "project_id",
    "taskId",
    "sessionId",
    "projectId",
  ])("rejects caller-supplied %s even when it matches a valid UUID", async (field) => {
    const token = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    try {
      const response = await handleSiteManagementProxy(
        request(token, { action: "site_status", [field]: FOREIGN_ID }),
        deps(),
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: "WorkerError",
        code: "SITE_MANAGEMENT_CALLER_AUTHORITY_FORBIDDEN",
        message: "Caller-supplied authority is forbidden",
        statusCode: 403,
      });
    } finally {
      revokeSandboxToken(token);
    }
  });

  test.each([
    { meta: { task_id: FOREIGN_ID } },
    { context: [{ sessionId: FOREIGN_ID }] },
    { payload: { nested: { project_id: FOREIGN_ID } } },
  ])("rejects nested caller authority instead of ignoring it", async (nested) => {
    const token = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    try {
      const response = await handleSiteManagementProxy(request(token, { action: "site_status", ...nested }), deps());
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: "SITE_MANAGEMENT_CALLER_AUTHORITY_FORBIDDEN" });
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("rejects unknown fields under the action-specific schema", async () => {
    const token = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    try {
      const response = await handleSiteManagementProxy(
        request(token, { action: "site_status", metadata: { harmless: true } }),
        deps(),
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "SITE_MANAGEMENT_INVALID_REQUEST", statusCode: 400 });
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("preserves string, null, and omitted publish_root values", async () => {
    const calls: string[] = [];
    const token = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    try {
      for (const body of [
        { action: "publish_site", publish_root: "dist" },
        { action: "publish_site", publish_root: null },
        { action: "publish_site" },
      ]) {
        expect((await handleSiteManagementProxy(request(token, body), deps(calls))).status).toBe(200);
      }
      expect(calls.filter((call) => call.startsWith("publish:"))).toEqual([
        "publish:dist",
        "publish:null",
        "publish:omitted",
      ]);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("passes who-can-open and the new link name through to the service", async () => {
    const calls: string[] = [];
    const token = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    try {
      for (const body of [
        { action: "set_site_access", access: "public" },
        { action: "set_site_access", access: "project" },
        { action: "rename_site_link", slug: "acme-launch" },
      ]) {
        expect((await handleSiteManagementProxy(request(token, body), deps(calls))).status).toBe(200);
      }
      expect(calls.filter((call) => call.startsWith("access:") || call.startsWith("rename:"))).toEqual([
        "access:public",
        "access:project",
        "rename:acme-launch",
      ]);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test.each([
    ["missing access", { action: "set_site_access" }],
    ["unknown access", { action: "set_site_access", access: "everyone" }],
    ["numeric access", { action: "set_site_access", access: 1 }],
    ["access with a slug", { action: "set_site_access", access: "public", slug: "acme" }],
    ["missing slug", { action: "rename_site_link" }],
    ["empty slug", { action: "rename_site_link", slug: "" }],
    ["over-limit slug", { action: "rename_site_link", slug: "s".repeat(49) }],
    ["slug with a hostname", { action: "rename_site_link", slug: "acme", hostname: "acme.com" }],
  ])("rejects a malformed access or link request: %s", async (_case, body) => {
    const calls: string[] = [];
    const token = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    try {
      const response = await handleSiteManagementProxy(request(token, body), deps(calls));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "SITE_MANAGEMENT_INVALID_REQUEST", statusCode: 400 });
      expect(calls.filter((call) => call.startsWith("access:") || call.startsWith("rename:"))).toEqual([]);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test.each([
    ["numeric page_path", { action: "add_or_update_page", file_path: "index.html", page_path: 42 }],
    ["empty page_path", { action: "add_or_update_page", file_path: "index.html", page_path: "" }],
    ["over-limit page_path", { action: "set_page_source", file_path: "index.html", page_path: `/${"p".repeat(200)}` }],
    ["numeric title", { action: "add_or_update_page", file_path: "index.html", title: 42 }],
    ["empty title", { action: "add_or_update_page", file_path: "index.html", title: "" }],
    ["over-limit title", { action: "add_or_update_page", file_path: "index.html", title: "t".repeat(161) }],
    ["numeric publish_root", { action: "publish_site", publish_root: 42 }],
    ["empty publish_root", { action: "publish_site", publish_root: "" }],
    ["unknown publish field", { action: "publish_site", publish_root: "dist", extra: true }],
  ])("rejects malformed provided optional field: %s", async (_case, body) => {
    const calls: string[] = [];
    const token = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    try {
      const response = await handleSiteManagementProxy(request(token, body), deps(calls));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "SITE_MANAGEMENT_INVALID_REQUEST", statusCode: 400 });
      expect(calls).toEqual([]);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("passes only the token-derived sandbox identity and scope to same-turn projection", async () => {
    const calls: string[] = [];
    const token = issueSandboxToken(
      "chat-44444444-5555-4666-8777-888888888888",
      SESSION_ID,
      RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT,
      TURN_ID,
    );
    try {
      const response = await handleSiteManagementProxy(
        request(token, { action: "add_or_update_page", file_path: "site/index.html" }),
        {
          ...deps(calls),
          projectWorkspaceFile: async (input) => {
            calls.push(`project:${input.sandboxName}:${input.scope.taskId}:${input.path}`);
          },
          createService: (serviceDeps) => ({
            ...fakeService(calls),
            addOrUpdatePage: async (input) => {
              await serviceDeps.projectWorkspaceFile?.(input.filePath);
              calls.push(`add:${input.filePath}`);
              return { ok: true };
            },
          }),
        },
      );
      expect(response.status).toBe(200);
      expect(calls).toContain(`project:chat-44444444-5555-4666-8777-888888888888:${TASK_ID}:site/index.html`);
      expect(calls).toContain("add:site/index.html");
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("a folder publish shares that folder with the token-derived sandbox, session and project", async () => {
    const calls: string[] = [];
    const vm = "pvm-44444444-5555-4666-8777-888888888888";
    const token = issueSandboxToken(vm, SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    try {
      const response = await handleSiteManagementProxy(
        request(token, { action: "publish_site", publish_root: "dist" }),
        {
          ...deps(calls),
          shareChatFolder: async (input) => {
            calls.push(`share:${input.sandboxName}:${input.runtimeServerId}:${input.scope.sessionId}:${input.folder}`);
          },
          createService: (serviceDeps) => ({
            ...fakeService(calls),
            publishSite: async (input) => {
              await serviceDeps.shareFolderWithProject?.(input?.publishRoot ?? "");
              calls.push(`publish:${input?.publishRoot}`);
              return { ok: true };
            },
          }),
        },
      );
      expect(response.status).toBe(200);
      expect(calls.filter((call) => !call.startsWith("scope:"))).toEqual([
        `share:${vm}:null:${SESSION_ID}:dist`,
        "publish:dist",
      ]);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test.each([...GATED_SITE_MANAGEMENT_ACTIONS])("rejects gated action %s at the broker", async (action) => {
    const token = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    try {
      const response = await handleSiteManagementProxy(request(token, { action }), deps());
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        code: "SITE_MANAGEMENT_GATED_ACTION_FORBIDDEN",
        message: "Gated site action is not available to agents",
        statusCode: 403,
      });
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("rejects an unknown action with 400", async () => {
    const token = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    try {
      const response = await handleSiteManagementProxy(request(token, { action: "surprise_site_action" }), deps());
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "SITE_MANAGEMENT_UNKNOWN_ACTION", statusCode: 400 });
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("preserves token revocation and rate limiting", async () => {
    const revoked = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    revokeSandboxToken(revoked);
    expect((await handleSiteManagementProxy(request(revoked, { action: "site_status" }), deps())).status).toBe(401);

    const live = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    try {
      const response = await handleSiteManagementProxy(request(live, { action: "site_status" }), {
        ...deps(),
        rateLimiter: { check: async () => ({ allowed: false as const, retryAfterMs: 2_000 }) },
      });
      expect(response.status).toBe(429);
      expect(response.headers.get("Retry-After")).toBe("2");
      expect(await response.json()).toMatchObject({ code: "SITE_MANAGEMENT_RATE_LIMITED", statusCode: 429 });
    } finally {
      revokeSandboxToken(live);
    }
  });

  test("fails closed as a retryable 503 when the durable site-token denylist cannot be read", async () => {
    const token = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    const calls: string[] = [];
    configureSandboxTokenDenylist({
      exists: async () => Promise.reject(new Error("redis internal detail")),
      get: async () => null,
      set: async () => "OK",
    } as never);
    try {
      const response = await handleSiteManagementProxy(request(token, { action: "site_status" }), deps(calls));
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: "WorkerError",
        code: "SITE_MANAGEMENT_DENYLIST_UNAVAILABLE",
        message: "Site management token denylist is unavailable",
        statusCode: 503,
      });
      expect(calls).toEqual([]);
    } finally {
      revokeSandboxToken(token);
    }
  });

  // Both halves of the same contract, asserted on one failure: the reason has to
  // land somewhere an operator can find it, and it must not land in the response.
  // Before this, the 5xx lane recorded only a counter, so a failing publish left
  // no trace at all.
  test("logs the 5xx reason without putting it in the response", async () => {
    const token = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    const stderr: string[] = [];
    const origWrite = process.stderr.write;
    process.stderr.write = ((chunk: unknown) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    const failingDeps = {
      ...deps(),
      loadScope: async () => {
        throw new Error("connect ECONNREFUSED postgresql://somic:hunter2@db:5432/somic");
      },
    };
    try {
      const response = await handleSiteManagementProxy(request(token, { action: "site_status" }), failingDeps);
      const body = await response.text();

      expect(response.status).toBe(500);
      // The designer and the agent still see the opaque message, and nothing else.
      expect(JSON.parse(body)).toEqual({
        error: "WorkerError",
        code: "SITE_MANAGEMENT_FAILED",
        message: "Site management request failed",
        statusCode: 500,
      });
      expect(body).not.toContain("ECONNREFUSED");

      const logged = stderr.join("");
      expect(logged).toContain("sandbox site management request failed");
      expect(logged).toContain("ECONNREFUSED");
      // The DSN password rides along in the driver's own prose; the shared
      // redactor is what keeps it out of the log and therefore out of Sentry.
      expect(logged).not.toContain("hunter2");
    } finally {
      process.stderr.write = origWrite;
      revokeSandboxToken(token);
    }
  });

  test("uses the independently supplied session header for revocable runtime tokens", async () => {
    const calls: string[] = [];
    const response = await handleSiteManagementProxy(request("rt_scoped", { action: "site_status" }), {
      ...deps(calls),
      verifyRuntimeToken: async (input) => {
        expect(input).toEqual({
          token: "rt_scoped",
          audience: RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT,
          sessionId: SESSION_ID,
        });
        return {
          ok: true,
          tokenId: "token-row",
          serverId: "77777777-8888-4999-8aaa-bbbbbbbbbbbb",
          teamId: TEAM_ID,
          projectId: PROJECT_ID,
          sessionId: SESSION_ID,
          turnId: TURN_ID,
        };
      },
    });
    expect(response.status).toBe(200);
    expect(calls[0]).toBe(`scope:${SESSION_ID}:${TURN_ID}`);
  });

  test("passes the rt_ token's runtimeServerId to the same-turn projector", async () => {
    const calls: string[] = [];
    const serverId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const response = await handleSiteManagementProxy(
      request("rt_scoped", { action: "add_or_update_page", file_path: "site/index.html" }),
      {
        ...deps(calls),
        verifyRuntimeToken: async () => ({
          ok: true,
          tokenId: "token-row",
          serverId,
          teamId: TEAM_ID,
          projectId: PROJECT_ID,
          sessionId: SESSION_ID,
          turnId: TURN_ID,
        }),
        projectWorkspaceFile: async (input) => {
          calls.push(`project:${input.sandboxName}:${input.runtimeServerId}:${input.path}`);
        },
        createService: (serviceDeps) => ({
          ...fakeService(calls),
          addOrUpdatePage: async (input) => {
            await serviceDeps.projectWorkspaceFile?.(input.filePath);
            return { ok: true };
          },
        }),
      },
    );
    expect(response.status).toBe(200);
    expect(calls).toContain(`project:${runtimeServerName(serverId)}:${serverId}:site/index.html`);
  });

  test("rejects an rt_ token whose server-derived project differs from the session-derived scope", async () => {
    const calls: string[] = [];
    const response = await handleSiteManagementProxy(request("rt_scoped", { action: "site_status" }), {
      ...deps(calls),
      verifyRuntimeToken: async () => ({
        ok: true,
        tokenId: "token-row",
        serverId: "77777777-8888-4999-8aaa-bbbbbbbbbbbb",
        teamId: TEAM_ID,
        projectId: FOREIGN_ID,
        sessionId: SESSION_ID,
        turnId: TURN_ID,
      }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "SITE_MANAGEMENT_SCOPE_MISMATCH", statusCode: 403 });
    expect(calls).not.toContain(`authority:${TASK_ID}:${PROJECT_ID}:${USER_ID}`);
  });

  test("rejects a project-files credential at the dedicated audience boundary", async () => {
    const token = issueSandboxToken(
      "site-management",
      SESSION_ID,
      RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION,
      TURN_ID,
    );
    try {
      const response = await handleSiteManagementProxy(request(token, { action: "site_status" }), deps());
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ code: "SITE_MANAGEMENT_INVALID_TOKEN", statusCode: 401 });
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("forwards service WorkerError through the stable envelope", async () => {
    const token = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    try {
      const response = await handleSiteManagementProxy(request(token, { action: "site_status" }), {
        ...deps(),
        createService: () => ({
          ...fakeService([]),
          siteStatus: async () => {
            throw new ValidationError("site mapping is invalid");
          },
        }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: "ValidationError",
        code: "VALIDATION_ERROR",
        message: "site mapping is invalid",
        statusCode: 400,
      });
    } finally {
      revokeSandboxToken(token);
    }
  });

  // Production 10.11: the chat's computer did not answer a publish's file read
  // in 30 s and the agent read only "Site management request failed". That 503
  // is written for the agent, so it passes; any other 5xx keeps the envelope.
  test("passes a publish's timed-out file read through as a retryable 503 and keeps other 5xx generic", async () => {
    const token = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    const publishFailingWith = (failure: Error) => ({
      ...deps(),
      createService: () => ({
        ...fakeService([]),
        publishSite: async () => {
          throw failure;
        },
      }),
    });
    const timedOut = new WorkerError(
      "Studio could not read site/index.html from this chat's computer because the computer did not answer in time, so nothing was published and the live site is unchanged.",
      WORKSPACE_FILE_READ_TIMED_OUT_CODE,
      503,
    );
    timedOut.cause = new Error("Vercel project workspace file read timed out after 30s at: attach");
    const fivexxBefore = getSandboxMetrics().broker_5xx_count;
    const stderr: string[] = [];
    const origWrite = process.stderr.write;
    process.stderr.write = ((chunk: unknown) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      const response = await handleSiteManagementProxy(
        request(token, { action: "publish_site" }),
        publishFailingWith(timedOut),
      );
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual(timedOut.toJSON());
      // Still a Studio-side failure for operators: counted, and logged with the step that timed out.
      expect(getSandboxMetrics().broker_5xx_count).toBe(fivexxBefore + 1);
      const logged = stderr.join("");
      expect(logged).toContain(WORKSPACE_FILE_READ_TIMED_OUT_CODE);
      expect(logged).toContain("timed out after 30s at: attach");

      const other = await handleSiteManagementProxy(
        request(token, { action: "publish_site" }),
        publishFailingWith(
          new WorkerError(
            "upstream said postgresql://secret@db",
            "SITE_MANAGEMENT_WORKSPACE_PROJECTION_UNAVAILABLE",
            503,
          ),
        ),
      );
      expect(other.status).toBe(500);
      expect(await other.json()).toMatchObject({
        code: "SITE_MANAGEMENT_FAILED",
        message: "Site management request failed",
      });
    } finally {
      process.stderr.write = origWrite;
      revokeSandboxToken(token);
    }
  });

  // The capture's stderr rode only in `cause`, so Sentry showed "capture
  // failed" with no reason at all for four production failures.
  test("logs a 5xx failure's cause next to its message", async () => {
    const token = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    const stderr: string[] = [];
    const origWrite = process.stderr.write;
    process.stderr.write = ((chunk: unknown) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      const response = await handleSiteManagementProxy(request(token, { action: "publish_site" }), {
        ...deps(),
        createService: () => ({
          ...fakeService([]),
          publishSite: async () => {
            throw new Error("Vercel project workspace file capture failed", {
              cause: new Error("error: workspace root is not a directory"),
            });
          },
        }),
      });
      expect(response.status).toBe(500);
      expect(stderr.join("")).toContain(
        "Error: Vercel project workspace file capture failed (cause: error: workspace root is not a directory)",
      );
    } finally {
      process.stderr.write = origWrite;
      revokeSandboxToken(token);
    }
  });

  test("maps unknown broker failures to a generic WorkerError without leaking the raw message", async () => {
    const token = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    try {
      const response = await handleSiteManagementProxy(request(token, { action: "site_status" }), {
        ...deps(),
        loadScope: async () => {
          throw new Error("postgresql://secret@internal/db");
        },
      });
      expect(response.status).toBe(500);
      const body = await response.json();
      expect(body).toEqual({
        error: "WorkerError",
        code: "SITE_MANAGEMENT_FAILED",
        message: "Site management request failed",
        statusCode: 500,
      });
      expect(JSON.stringify(body)).not.toContain("secret");
      expect(JSON.stringify(body)).not.toContain("postgresql");
    } finally {
      revokeSandboxToken(token);
    }
  });

  test.each([
    new WorkerError("postgresql://worker-secret@internal/db", "DATABASE_ERROR", 500),
    new DatabaseError("postgresql://database-secret@internal/db"),
  ])("redacts the message of a 5xx %s while keeping the stable generic envelope", async (failure) => {
    const token = issueSandboxToken("site-management", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, TURN_ID);
    try {
      const response = await handleSiteManagementProxy(request(token, { action: "site_status" }), {
        ...deps(),
        loadScope: async () => {
          throw failure;
        },
      });
      expect(response.status).toBe(500);
      const body = await response.json();
      expect(body).toEqual({
        error: "WorkerError",
        code: "SITE_MANAGEMENT_FAILED",
        message: "Site management request failed",
        statusCode: 500,
      });
      expect(JSON.stringify(body)).not.toContain("secret");
      expect(JSON.stringify(body)).not.toContain(failure.message);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("broker source imports no gated site operation", async () => {
    const source = await Bun.file(new URL("../proxy/site-management.ts", import.meta.url)).text();
    for (const forbidden of ["unpublish", "deletePage", "delete_page", "attachDomain", "customDomain"]) {
      expect(source).not.toContain(forbidden);
    }
  });

  test("the API server mounts the broker through the shared prefix", async () => {
    const server = await Bun.file(new URL("../../api/server.ts", import.meta.url)).text();
    const listen = await Bun.file(new URL("../../api/server-listen.ts", import.meta.url)).text();
    const routes = await Bun.file(new URL("../../api/sandbox-tool-broker-routes.ts", import.meta.url)).text();
    expect(listen).toContain("routeSandboxToolBroker(req, pathname, deps.sandboxToolBrokerDeps)");
    expect(server).toContain("verifyRuntimeToken: verifyRuntimeProxyToken");
    expect(routes).toContain('import { handleSiteManagementProxy } from "@/sandbox/proxy/site-management.ts";');
    expect(routes).toContain("pathname.startsWith(SITE_MANAGEMENT_PROXY_PREFIX)");
    expect(routes).toContain("return observeBrokerRequest(req, SITE_MANAGEMENT_PROXY_PREFIX, (identifyRequest) =>");
    expect(routes).toContain("handleSiteManagementProxy(req, {");
    expect(routes).toContain("verifyRuntimeToken: deps.verifyRuntimeToken");
  });
});
