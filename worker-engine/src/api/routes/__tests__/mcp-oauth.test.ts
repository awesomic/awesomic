import { afterEach, describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { _resetTeamSecretKeyCacheForTests, decryptTeamSecret } from "@/secrets/team-secrets.ts";
import { ForbiddenError, NotFoundError } from "@/shared/index.ts";
import { createMcpOAuthRoutes } from "../mcp-oauth.ts";

const TEAM_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_TEAM_ID = "11111111-1111-4111-8111-111111111112";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const INSTALLATION_ID = "55555555-5555-4555-8555-555555555555";
const SERVER_ID = "66666666-6666-4666-8666-666666666666";
const VERSION_ID = "77777777-7777-4777-8777-777777777777";
const PROJECT_ID = "88888888-8888-4888-8888-888888888888";
const TASK_ID = "99999999-9999-4999-8999-999999999999";
// Restored, not deleted, after each test: CI runs this file in one process with
// other suites that need the step's own SOMIC_SECRET_ENC_KEY.
const OAUTH_ENV_KEYS = [
  "SLACK_MCP_CLIENT_ID",
  "SLACK_MCP_CLIENT_SECRET",
  "SLACK_MCP_REDIRECT_URI",
  "ORDINAL_MCP_CLIENT_ID",
  "ORDINAL_MCP_CLIENT_SECRET",
  "ORDINAL_MCP_REDIRECT_URI",
  "FIGMA_MCP_CLIENT_ID",
  "FIGMA_MCP_CLIENT_SECRET",
  "FIGMA_MCP_REDIRECT_URI",
  "FIGMA_TOOL_OAUTH_CLIENT_ID",
  "FIGMA_TOOL_OAUTH_CLIENT_SECRET",
  "FIGMA_TOOL_OAUTH_REDIRECT_URI",
  "FIGMA_OAUTH_CLIENT_ID",
  "FIGMA_OAUTH_CLIENT_SECRET",
  "FIGMA_OAUTH_REDIRECT_URI",
  "FIGMA_OAUTH_SCOPES",
  "SOMIC_SECRET_ENC_KEY",
  "UI_BASE_URL",
  "WORKER_BASE_URL",
  "NODE_ENV",
] as const;
const ORIGINAL_ENV = new Map(OAUTH_ENV_KEYS.map((key) => [key, process.env[key]]));

const adminCtx: AuthContext = {
  userId: USER_ID,
  email: "user@test.local",
  name: "User",
  userRole: "user",
  sessionToken: "token",
  teamId: TEAM_ID,
  teamName: "Team",
  teamRole: "admin",
};

const memberCtx: AuthContext = { ...adminCtx, teamRole: "member" };
const otherTeamAdminCtx: AuthContext = { ...adminCtx, teamId: OTHER_TEAM_ID };

function slackInstallationRow(overrides: Record<string, unknown> = {}) {
  return {
    installation_id: INSTALLATION_ID,
    team_id: TEAM_ID,
    server_id: SERVER_ID,
    version_id: VERSION_ID,
    status: "needs_config",
    server_status: "active",
    validation_status: "passed",
    slug: "slack",
    settings: {},
    ...overrides,
  };
}

function ordinalInstallationRow(overrides: Record<string, unknown> = {}) {
  return {
    installation_id: INSTALLATION_ID,
    team_id: TEAM_ID,
    server_id: SERVER_ID,
    version_id: VERSION_ID,
    status: "needs_config",
    server_status: "active",
    validation_status: "passed",
    slug: "ordinal",
    settings: {},
    ...overrides,
  };
}

function figmaInstallationRow(overrides: Record<string, unknown> = {}) {
  return {
    installation_id: INSTALLATION_ID,
    team_id: TEAM_ID,
    server_id: SERVER_ID,
    version_id: VERSION_ID,
    status: "needs_config",
    server_status: "active",
    validation_status: "passed",
    slug: "figma",
    settings: {},
    ...overrides,
  };
}

function poolWithRows(rows: unknown[][]) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  return {
    calls,
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      return { rows: rows.shift() ?? [] };
    },
  };
}

function setSlackOAuthEnv() {
  process.env.SLACK_MCP_CLIENT_ID = "client.123";
  process.env.SLACK_MCP_CLIENT_SECRET = "secret";
  process.env.SLACK_MCP_REDIRECT_URI = "https://worker.test/api/mcp/oauth/callback";
  process.env.SOMIC_SECRET_ENC_KEY = "12345678901234567890123456789012";
  process.env.UI_BASE_URL = "https://ui.test";
  _resetTeamSecretKeyCacheForTests();
}

function setOrdinalDynamicOAuthEnv() {
  process.env.SOMIC_SECRET_ENC_KEY = "12345678901234567890123456789012";
  process.env.UI_BASE_URL = "https://ui.test";
  process.env.WORKER_BASE_URL = "https://worker.test";
  _resetTeamSecretKeyCacheForTests();
}

function setOrdinalOAuthEnv() {
  process.env.ORDINAL_MCP_CLIENT_ID = "ordinal-client";
  process.env.ORDINAL_MCP_REDIRECT_URI = "https://worker.test/api/mcp/oauth/callback";
  process.env.SOMIC_SECRET_ENC_KEY = "12345678901234567890123456789012";
  process.env.UI_BASE_URL = "https://ui.test";
  _resetTeamSecretKeyCacheForTests();
}

function setFigmaOAuthEnv() {
  process.env.FIGMA_OAUTH_CLIENT_ID = "figma-client";
  process.env.FIGMA_OAUTH_CLIENT_SECRET = "figma-secret";
  process.env.FIGMA_OAUTH_REDIRECT_URI = "https://worker.test/api/integrations/figma/oauth/callback";
  process.env.FIGMA_TOOL_OAUTH_REDIRECT_URI = "https://worker.test/api/mcp/oauth/callback";
  process.env.SOMIC_SECRET_ENC_KEY = "12345678901234567890123456789012";
  process.env.UI_BASE_URL = "https://ui.test";
  _resetTeamSecretKeyCacheForTests();
}

async function collectScopedOrdinalBindingParams(
  redirectTarget: string,
  callbackCtx: AuthContext = adminCtx,
  collaboratorRole: "editor" | "viewer" = "editor",
): Promise<unknown[] | undefined> {
  setOrdinalDynamicOAuthEnv();
  const fetchImpl = async (_url: string | URL | Request, _init?: RequestInit) => {
    return Response.json({
      access_token: "ordinal-access-token",
      token_type: "bearer",
      scope: "openid email profile",
    });
  };
  const pool = poolWithRows([
    [
      {
        installation_id: INSTALLATION_ID,
        team_id: TEAM_ID,
        user_id: USER_ID,
        pkce_verifier: "verifier",
        redirect_target: redirectTarget,
      },
    ],
    [
      ordinalInstallationRow({
        settings: {
          ordinal_oauth_client_id: "dynamic-ordinal-client",
          ordinal_oauth_redirect_uri: "https://worker.test/api/mcp/oauth/callback",
        },
      }),
    ],
    [],
    [
      {
        status: "needs_config",
        secret_schema: { ORDINAL_MCP_ACCESS_TOKEN: { required: true } },
        stored: ["ORDINAL_MCP_ACCESS_TOKEN"],
      },
    ],
    [],
    [{ exists: true }],
    [
      {
        id: PROJECT_ID,
        visibility: "private",
        default_access: "none",
        created_by: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      },
    ],
    [{ role: collaboratorRole }],
    [
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        team_id: TEAM_ID,
        installation_id: INSTALLATION_ID,
        server_id: SERVER_ID,
        version_id: VERSION_ID,
        scope_type: "project",
        scope_id: PROJECT_ID,
        enabled: true,
        priority: 100,
        activation_mode: "available",
        created_at: "2026-06-02T00:00:00Z",
      },
    ],
  ]);
  const routes = createMcpOAuthRoutes({ pool: pool as never, fetchImpl: fetchImpl as never });

  const res = await routes.oauthCallback(
    new Request("http://x/api/mcp/oauth/callback?state=state-123&code=code"),
    callbackCtx,
  );

  expect(res.status).toBe(302);
  return pool.calls.find((call) => call.sql.includes("INSERT INTO mcp_bindings"))?.params;
}

describe("createMcpOAuthRoutes", () => {
  afterEach(() => {
    for (const [key, value] of ORIGINAL_ENV) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    _resetTeamSecretKeyCacheForTests();
  });

  test("requires team admin and worker OAuth config before starting Slack OAuth", async () => {
    setSlackOAuthEnv();
    const pool = poolWithRows([[slackInstallationRow()]]);
    const routes = createMcpOAuthRoutes({ pool: pool as never });

    await expect(
      routes.startOAuth(new Request(`http://x/mcp/installations/${INSTALLATION_ID}/oauth/start`), memberCtx),
    ).rejects.toBeInstanceOf(ForbiddenError);

    delete process.env.SLACK_MCP_CLIENT_SECRET;
    const res = await routes.startOAuth(
      new Request(`http://x/mcp/installations/${INSTALLATION_ID}/oauth/start`),
      adminCtx,
    );
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(503);
    expect(body.error).toBe("oauth_not_configured");
  });

  test("creates a PKCE state row and redirects to Slack with read scopes", async () => {
    setSlackOAuthEnv();
    const pool = poolWithRows([[slackInstallationRow()], []]);
    const routes = createMcpOAuthRoutes({ pool: pool as never });

    const res = await routes.startOAuth(
      new Request(
        `http://x/mcp/installations/${INSTALLATION_ID}/oauth/start?return_to=${encodeURIComponent("/apps/slack?project=abc")}`,
      ),
      adminCtx,
    );

    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe("https://slack.com/oauth/v2_user/authorize");
    expect(location.searchParams.get("client_id")).toBe("client.123");
    expect(location.searchParams.get("redirect_uri")).toBe("https://worker.test/api/mcp/oauth/callback");
    expect(location.searchParams.get("response_type")).toBe("code");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.get("scope")).toContain("search:read.public");
    expect(location.searchParams.get("scope")).toContain("channels:history");
    expect(location.searchParams.get("scope")).not.toContain("chat:write");
    expect(pool.calls[1]?.sql).toContain("INSERT INTO mcp_oauth_states");
    expect(pool.calls[1]?.params[0]).toBe(INSTALLATION_ID);
    expect(pool.calls[1]?.params[3]).toBe(location.searchParams.get("state"));
    expect(pool.calls[1]?.params[5]).toBe("/apps/slack?project=abc");
  });

  test("does not let another team's admin start OAuth for an installation", async () => {
    setSlackOAuthEnv();
    const pool = poolWithRows([[]]);
    const routes = createMcpOAuthRoutes({ pool: pool as never });

    await expect(
      routes.startOAuth(new Request(`http://x/mcp/installations/${INSTALLATION_ID}/oauth/start`), otherTeamAdminCtx),
    ).rejects.toBeInstanceOf(NotFoundError);

    expect(pool.calls[0]?.sql).toContain("mi.id = $1");
    expect(pool.calls[0]?.sql).toContain("mi.team_id = $2");
    expect(pool.calls[0]?.params).toEqual([INSTALLATION_ID, OTHER_TEAM_ID]);
  });

  test("OAuth callback stores the Slack user token and marks the installation configured", async () => {
    setSlackOAuthEnv();
    let tokenRequestBody = "";
    const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
      tokenRequestBody = String(init?.body);
      return Response.json({
        ok: true,
        access_token: "xoxp-slack-token",
        scope: "search:read.public,channels:history",
        authed_user: { id: "U123" },
        team: { id: "T123", name: "Awesomic Studio Slack" },
      });
    };
    const pool = poolWithRows([
      [
        {
          installation_id: INSTALLATION_ID,
          team_id: TEAM_ID,
          user_id: USER_ID,
          pkce_verifier: "verifier",
          redirect_target: "/apps/slack?project=abc",
        },
      ],
      [slackInstallationRow()],
      [],
      [
        {
          status: "needs_config",
          secret_schema: { SLACK_MCP_ACCESS_TOKEN: { required: true } },
          stored: ["SLACK_MCP_ACCESS_TOKEN"],
        },
      ],
      [],
    ]);
    const routes = createMcpOAuthRoutes({ pool: pool as never, fetchImpl: fetchImpl as never });

    const res = await routes.oauthCallback(
      new Request("http://x/api/mcp/oauth/callback?state=state-123&code=code"),
      adminCtx,
    );

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://ui.test/apps/slack?project=abc&mcp_oauth=connected");
    expect(tokenRequestBody).toContain("code=code");
    expect(tokenRequestBody).toContain("code_verifier=verifier");
    expect(pool.calls[0]?.sql).toContain("DELETE FROM mcp_oauth_states");
    expect(pool.calls[2]?.sql).toContain("INSERT INTO mcp_installation_secrets");
    expect(pool.calls[2]?.sql).toContain("UPDATE mcp_installations");
    expect(pool.calls[2]?.params[3]).toBe("SLACK_MCP_ACCESS_TOKEN");
    expect(decryptTeamSecret(String(pool.calls[2]?.params[5]))).toBe("xoxp-slack-token");
    expect(pool.calls[2]?.params[2]).toContain('"team_id":"T123"');
    expect(pool.calls[4]?.params).toEqual([INSTALLATION_ID, "configured"]);
  });

  test("OAuth callback cannot persist a secret when the account fence rejects the installation update", async () => {
    setSlackOAuthEnv();
    const fetchImpl = async () =>
      Response.json({
        ok: true,
        access_token: "xoxp-rejected-token",
        scope: "search:read.public",
        authed_user: { id: "U123" },
        team: { id: "T123", name: "Awesomic Studio Slack" },
      });
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const initialRows = [
      [
        {
          installation_id: INSTALLATION_ID,
          team_id: TEAM_ID,
          user_id: USER_ID,
          pkce_verifier: "verifier",
          redirect_target: "/apps/slack?project=abc",
        },
      ],
      [slackInstallationRow()],
    ];
    const pool = {
      calls,
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (initialRows.length > 0) return { rows: initialRows.shift() ?? [] };
        if (sql.includes("WITH eligible AS MATERIALIZED")) return { rows: [], rowCount: 0 };
        throw new Error(`unexpected query after account fence: ${sql}`);
      },
    };
    const routes = createMcpOAuthRoutes({ pool: pool as never, fetchImpl: fetchImpl as never });

    const res = await routes.oauthCallback(
      new Request("http://x/api/mcp/oauth/callback?state=state-123&code=code"),
      adminCtx,
    );

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      "https://ui.test/apps/slack?project=abc&mcp_oauth=failed&reason=account_unavailable",
    );
    const persistence = calls.filter(
      (call) => call.sql.includes("mcp_installation_secrets") || call.sql.includes("UPDATE mcp_installations"),
    );
    expect(persistence).toHaveLength(1);
    expect(persistence[0]?.sql).toContain("SELECT id FROM users WHERE id = $5 AND disabled = FALSE FOR UPDATE");
    expect(persistence[0]?.sql).toContain("updated_installation AS");
    expect(persistence[0]?.sql).toContain("INSERT INTO mcp_installation_secrets");
  });

  test("creates a PKCE state row and redirects to Ordinal OAuth with OIDC scopes", async () => {
    setOrdinalOAuthEnv();
    const pool = poolWithRows([[ordinalInstallationRow()], []]);
    const routes = createMcpOAuthRoutes({ pool: pool as never });

    const res = await routes.startOAuth(
      new Request(
        `http://x/mcp/installations/${INSTALLATION_ID}/oauth/start?return_to=${encodeURIComponent("/apps/ordinal?project=abc")}`,
      ),
      adminCtx,
    );

    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe(
      "https://mletdxmpsjlbfpnymbcu.supabase.co/auth/v1/oauth/authorize",
    );
    expect(location.searchParams.get("client_id")).toBe("ordinal-client");
    expect(location.searchParams.get("redirect_uri")).toBe("https://worker.test/api/mcp/oauth/callback");
    expect(location.searchParams.get("response_type")).toBe("code");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.get("scope")).toBe("openid email profile");
    expect(pool.calls[1]?.params[0]).toBe(INSTALLATION_ID);
    expect(pool.calls[1]?.params[5]).toBe("/apps/ordinal?project=abc");
  });

  test("dynamically registers an Ordinal OAuth client when env config is absent", async () => {
    setOrdinalDynamicOAuthEnv();
    let registrationUrl = "";
    let registrationBody = "";
    const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
      registrationUrl = String(url);
      registrationBody = String(init?.body);
      return Response.json({ client_id: "dynamic-ordinal-client", client_type: "public" }, { status: 201 });
    };
    const pool = poolWithRows([[ordinalInstallationRow()], [], []]);
    const routes = createMcpOAuthRoutes({ pool: pool as never, fetchImpl: fetchImpl as never });

    const res = await routes.startOAuth(
      new Request(
        `http://worker.test/mcp/installations/${INSTALLATION_ID}/oauth/start?return_to=${encodeURIComponent("/apps/ordinal?project=abc")}`,
      ),
      adminCtx,
    );

    expect(res.status).toBe(302);
    expect(registrationUrl).toBe("https://mletdxmpsjlbfpnymbcu.supabase.co/auth/v1/oauth/clients/register");
    expect(registrationBody).toContain('"token_endpoint_auth_method":"none"');
    expect(registrationBody).toContain('"redirect_uris":["https://worker.test/api/mcp/oauth/callback"]');
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.searchParams.get("client_id")).toBe("dynamic-ordinal-client");
    expect(location.searchParams.get("redirect_uri")).toBe("https://worker.test/api/mcp/oauth/callback");
    expect(pool.calls[1]?.sql).toContain("UPDATE mcp_installations");
    expect(pool.calls[1]?.params[2]).toContain('"ordinal_oauth_client_id":"dynamic-ordinal-client"');
    expect(pool.calls[2]?.sql).toContain("INSERT INTO mcp_oauth_states");
  });

  test("dynamically registers Ordinal OAuth from a local .awe host outside production", async () => {
    setOrdinalDynamicOAuthEnv();
    delete process.env.WORKER_BASE_URL;
    process.env.NODE_ENV = "development";
    let registrationBody = "";
    const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
      registrationBody = String(init?.body);
      return Response.json({ client_id: "dynamic-ordinal-client", client_type: "public" }, { status: 201 });
    };
    const pool = poolWithRows([[ordinalInstallationRow()], [], []]);
    const routes = createMcpOAuthRoutes({ pool: pool as never, fetchImpl: fetchImpl as never });

    const res = await routes.startOAuth(
      new Request(`http://apple-studio.awe/mcp/installations/${INSTALLATION_ID}/oauth/start`),
      adminCtx,
    );

    expect(res.status).toBe(302);
    expect(registrationBody).toContain('"redirect_uris":["http://apple-studio.awe/api/mcp/oauth/callback"]');
    expect(new URL(res.headers.get("location") ?? "").searchParams.get("redirect_uri")).toBe(
      "http://apple-studio.awe/api/mcp/oauth/callback",
    );
  });

  test("production Ordinal OAuth rejects direct .awe fallback without a configured base", async () => {
    setOrdinalDynamicOAuthEnv();
    delete process.env.WORKER_BASE_URL;
    process.env.NODE_ENV = "production";
    let registrationCalls = 0;
    const pool = poolWithRows([[ordinalInstallationRow()]]);
    const routes = createMcpOAuthRoutes({
      pool: pool as never,
      fetchImpl: (async () => {
        registrationCalls += 1;
        return Response.json({ client_id: "unexpected" }, { status: 201 });
      }) as never,
    });

    const res = await routes.startOAuth(
      new Request(`http://apple-studio.awe/mcp/installations/${INSTALLATION_ID}/oauth/start`),
      adminCtx,
    );

    expect(res.status).toBe(503);
    expect(registrationCalls).toBe(0);
    expect(pool.calls).toHaveLength(1);
  });

  test("production Ordinal OAuth uses the configured public base despite spoofed forwarded headers", async () => {
    setOrdinalDynamicOAuthEnv();
    process.env.NODE_ENV = "production";
    process.env.WORKER_BASE_URL = "https://studio.example.test";
    let registrationBody = "";
    const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
      registrationBody = String(init?.body);
      return Response.json({ client_id: "dynamic-ordinal-client", client_type: "public" }, { status: 201 });
    };
    const pool = poolWithRows([[ordinalInstallationRow()], [], []]);
    const routes = createMcpOAuthRoutes({ pool: pool as never, fetchImpl: fetchImpl as never });

    const res = await routes.startOAuth(
      new Request(`https://studio.example.test/mcp/installations/${INSTALLATION_ID}/oauth/start`, {
        headers: {
          "x-forwarded-host": "attacker.awe",
          "x-forwarded-proto": "http",
        },
      }),
      adminCtx,
    );

    expect(res.status).toBe(302);
    expect(registrationBody).toContain('"redirect_uris":["https://studio.example.test/api/mcp/oauth/callback"]');
    expect(new URL(res.headers.get("location") ?? "").searchParams.get("redirect_uri")).toBe(
      "https://studio.example.test/api/mcp/oauth/callback",
    );
  });

  test("dynamic Ordinal OAuth registration does not trust a non-local request host", async () => {
    setOrdinalDynamicOAuthEnv();
    delete process.env.WORKER_BASE_URL;
    const pool = poolWithRows([[ordinalInstallationRow()]]);
    const routes = createMcpOAuthRoutes({ pool: pool as never });

    const res = await routes.startOAuth(
      new Request(`http://attacker.test/mcp/installations/${INSTALLATION_ID}/oauth/start`),
      adminCtx,
    );
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(503);
    expect(body.error).toBe("oauth_not_configured");
    expect(pool.calls).toHaveLength(1);
  });

  test("OAuth callback stores the Ordinal access token", async () => {
    setOrdinalDynamicOAuthEnv();
    let tokenRequestBody = "";
    const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
      tokenRequestBody = String(init?.body);
      return Response.json({
        access_token: "ordinal-access-token",
        token_type: "bearer",
        scope: "openid email profile",
      });
    };
    const pool = poolWithRows([
      [
        {
          installation_id: INSTALLATION_ID,
          team_id: TEAM_ID,
          user_id: USER_ID,
          pkce_verifier: "verifier",
          redirect_target: "/apps/ordinal?project=abc",
        },
      ],
      [
        ordinalInstallationRow({
          settings: {
            ordinal_oauth_client_id: "dynamic-ordinal-client",
            ordinal_oauth_redirect_uri: "https://worker.test/api/mcp/oauth/callback",
          },
        }),
      ],
      [],
      [
        {
          status: "needs_config",
          secret_schema: { ORDINAL_MCP_ACCESS_TOKEN: { required: true } },
          stored: ["ORDINAL_MCP_ACCESS_TOKEN"],
        },
      ],
      [],
    ]);
    const routes = createMcpOAuthRoutes({ pool: pool as never, fetchImpl: fetchImpl as never });

    const res = await routes.oauthCallback(
      new Request("http://x/api/mcp/oauth/callback?state=state-123&code=code"),
      adminCtx,
    );

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://ui.test/apps/ordinal?project=abc&mcp_oauth=connected");
    expect(tokenRequestBody).toContain("client_id=dynamic-ordinal-client");
    expect(tokenRequestBody).toContain("code=code");
    expect(tokenRequestBody).toContain("code_verifier=verifier");
    expect(tokenRequestBody).not.toContain("client_secret=");
    expect(pool.calls[2]?.params[3]).toBe("ORDINAL_MCP_ACCESS_TOKEN");
    expect(decryptTeamSecret(String(pool.calls[2]?.params[5]))).toBe("ordinal-access-token");
    expect(pool.calls[2]?.params[2]).toContain('"provider":"ordinal"');
    expect(pool.calls[4]?.params).toEqual([INSTALLATION_ID, "configured"]);
  });

  test("OAuth callback enables scoped Ordinal runtime availability from the return target", async () => {
    await expect(
      collectScopedOrdinalBindingParams(`/apps/ordinal?project=${PROJECT_ID}&task=${TASK_ID}`),
    ).resolves.toEqual([TEAM_ID, INSTALLATION_ID, SERVER_ID, VERSION_ID, "project", PROJECT_ID, "available", USER_ID]);
  });

  test("OAuth callback still enables scoped Ordinal runtime availability from a legacy tools return target", async () => {
    await expect(
      collectScopedOrdinalBindingParams(`/tools/ordinal?project=${PROJECT_ID}&task=${TASK_ID}`),
    ).resolves.toEqual([TEAM_ID, INSTALLATION_ID, SERVER_ID, VERSION_ID, "project", PROJECT_ID, "available", USER_ID]);
  });

  test("OAuth callback enables scoped Ordinal runtime availability from an Explore app return target", async () => {
    await expect(
      collectScopedOrdinalBindingParams(`/explore/apps/ordinal?project=${PROJECT_ID}&from=project`),
    ).resolves.toEqual([TEAM_ID, INSTALLATION_ID, SERVER_ID, VERSION_ID, "project", PROJECT_ID, "available", USER_ID]);
  });

  test("OAuth callback ignores project ids on Explore pages other than one app's details", async () => {
    for (const target of [
      `/explore?project=${PROJECT_ID}`,
      `/explore/skills/research?project=${PROJECT_ID}`,
      `/explore/apps/ordinal/extra?project=${PROJECT_ID}`,
      `/explore/appsx/ordinal?project=${PROJECT_ID}`,
    ]) {
      await expect(collectScopedOrdinalBindingParams(target)).resolves.toBeUndefined();
    }
  });

  test("OAuth callback does not create a project binding for a viewer return target", async () => {
    await expect(
      collectScopedOrdinalBindingParams(`/apps/ordinal?project=${PROJECT_ID}`, memberCtx, "viewer"),
    ).resolves.toBeUndefined();
  });

  test("creates a PKCE state row and redirects to Figma REST OAuth with file-read scopes", async () => {
    setFigmaOAuthEnv();
    const pool = poolWithRows([[figmaInstallationRow()], []]);
    const routes = createMcpOAuthRoutes({ pool: pool as never });

    const res = await routes.startOAuth(
      new Request(
        `http://x/mcp/installations/${INSTALLATION_ID}/oauth/start?return_to=${encodeURIComponent("/apps/figma?project=abc")}`,
      ),
      adminCtx,
    );

    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe("https://www.figma.com/oauth");
    expect(location.searchParams.get("client_id")).toBe("figma-client");
    expect(location.searchParams.get("redirect_uri")).toBe("https://worker.test/api/mcp/oauth/callback");
    expect(location.searchParams.get("response_type")).toBe("code");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.get("scope")).toBe("file_content:read,file_metadata:read,current_user:read");
    expect(pool.calls[1]?.sql).toContain("INSERT INTO mcp_oauth_states");
    expect(pool.calls[1]?.params[0]).toBe(INSTALLATION_ID);
    expect(pool.calls[1]?.params[5]).toBe("/apps/figma?project=abc");
  });

  test("normalizes stale Figma scope overrides before redirecting REST OAuth", async () => {
    setFigmaOAuthEnv();
    process.env.FIGMA_OAUTH_SCOPES = "files:read";
    const pool = poolWithRows([[figmaInstallationRow()], []]);
    const routes = createMcpOAuthRoutes({ pool: pool as never });

    const res = await routes.startOAuth(
      new Request(`http://x/mcp/installations/${INSTALLATION_ID}/oauth/start`),
      adminCtx,
    );

    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe("https://www.figma.com/oauth");
    expect(location.searchParams.get("scope")).toBe("file_content:read,file_metadata:read,current_user:read");
  });

  test("OAuth callback stores the Figma REST access token and connected user metadata", async () => {
    setFigmaOAuthEnv();
    let tokenRequestUrl = "";
    let tokenRequestBody = "";
    const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target === "https://api.figma.com/v1/me") {
        return Response.json({ id: "figma-user-1", handle: "designer" });
      }
      tokenRequestUrl = target;
      tokenRequestBody = String(init?.body);
      return Response.json({
        access_token: "figma-access-token",
        refresh_token: "figma-refresh-token",
        scope: "file_content:read,file_metadata:read",
      });
    };
    const pool = poolWithRows([
      [
        {
          installation_id: INSTALLATION_ID,
          team_id: TEAM_ID,
          user_id: USER_ID,
          pkce_verifier: "verifier",
          redirect_target: "/apps/figma?project=abc",
        },
      ],
      [figmaInstallationRow()],
      [],
      [
        {
          status: "needs_config",
          secret_schema: { FIGMA_MCP_ACCESS_TOKEN: { type: "oauth_access_token", required: true } },
          stored: ["FIGMA_MCP_ACCESS_TOKEN"],
        },
      ],
      [],
    ]);
    const routes = createMcpOAuthRoutes({ pool: pool as never, fetchImpl: fetchImpl as never });

    const res = await routes.oauthCallback(
      new Request("http://x/api/mcp/oauth/callback?state=state-123&code=code"),
      adminCtx,
    );

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://ui.test/apps/figma?project=abc&mcp_oauth=connected");
    expect(tokenRequestUrl).toBe("https://api.figma.com/v1/oauth/token");
    expect(tokenRequestBody).toContain("client_id=figma-client");
    expect(tokenRequestBody).toContain("client_secret=figma-secret");
    expect(tokenRequestBody).toContain("code=code");
    expect(tokenRequestBody).toContain("code_verifier=verifier");
    expect(pool.calls[2]?.params[3]).toBe("FIGMA_MCP_ACCESS_TOKEN");
    expect(decryptTeamSecret(String(pool.calls[2]?.params[5]))).toBe("figma-access-token");
    expect(pool.calls[2]?.params[2]).toContain('"provider":"figma"');
    expect(pool.calls[2]?.params[2]).toContain('"figma_user_handle":"designer"');
    expect(pool.calls[2]?.params[2]).toContain('"connected_by_label":"@designer"');
    expect(pool.calls[4]?.params).toEqual([INSTALLATION_ID, "configured"]);
  });

  test("OAuth callback still redirects connected when status recompute fails after token storage", async () => {
    setSlackOAuthEnv();
    const fetchImpl = async () =>
      Response.json({
        ok: true,
        access_token: "xoxp-slack-token",
        scope: "search:read.public",
        authed_user: { id: "U123" },
        team: { id: "T123", name: "Awesomic Studio Slack" },
      });
    const rows = [
      [
        {
          installation_id: INSTALLATION_ID,
          team_id: TEAM_ID,
          user_id: USER_ID,
          pkce_verifier: "verifier",
          redirect_target: "/apps/slack?project=abc",
        },
      ],
      [slackInstallationRow()],
      [],
      [],
    ];
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      calls,
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (sql.includes("SELECT mi.status")) {
          throw new Error("temporary recompute failure");
        }
        return { rows: rows.shift() ?? [] };
      },
    };
    const routes = createMcpOAuthRoutes({ pool: pool as never, fetchImpl: fetchImpl as never });

    const res = await routes.oauthCallback(
      new Request("http://x/api/mcp/oauth/callback?state=state-123&code=code"),
      adminCtx,
    );

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://ui.test/apps/slack?project=abc&mcp_oauth=connected");
    expect(pool.calls[2]?.sql).toContain("INSERT INTO mcp_installation_secrets");
    expect(pool.calls[2]?.sql).toContain("settings = COALESCE(settings");
    expect(pool.calls[3]?.sql).toContain("SELECT mi.status");
  });

  test("OAuth callback consumes state once and redirects expired states safely", async () => {
    setSlackOAuthEnv();
    const pool = poolWithRows([[]]);
    const routes = createMcpOAuthRoutes({ pool: pool as never });

    const res = await routes.oauthCallback(
      new Request("http://x/mcp/oauth/callback?state=expired&code=code"),
      adminCtx,
    );

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://ui.test/apps?mcp_oauth=failed&reason=state_expired");
    expect(pool.calls[0]?.sql).toContain("DELETE FROM mcp_oauth_states");
  });

  test("a Slack connect link started by another user never stores the completing user's token", async () => {
    setSlackOAuthEnv();
    let tokenExchanges = 0;
    const fetchImpl = async () => {
      tokenExchanges += 1;
      return Response.json({ ok: true, access_token: "xoxp-victim-token", authed_user: { id: "U999" } });
    };
    const pool = poolWithRows([
      [
        {
          installation_id: INSTALLATION_ID,
          team_id: TEAM_ID,
          user_id: USER_ID,
          pkce_verifier: "verifier",
          redirect_target: "/apps/slack?project=abc",
        },
      ],
      [slackInstallationRow()],
      [],
    ]);
    const routes = createMcpOAuthRoutes({ pool: pool as never, fetchImpl: fetchImpl as never });
    const victimCtx: AuthContext = { ...adminCtx, userId: "33333333-3333-4333-8333-333333333333", teamId: null };

    const res = await routes.oauthCallback(
      new Request("http://x/api/mcp/oauth/callback?state=state-123&code=code"),
      victimCtx,
    );

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://ui.test/apps?mcp_oauth=failed&reason=state_mismatch");
    expect(tokenExchanges).toBe(0);
    expect(pool.calls.some((call) => call.sql.includes("mcp_installation_secrets"))).toBe(false);
  });

  test("OAuth callback redirects failed when the installation is deleted after state consumption", async () => {
    setSlackOAuthEnv();
    const pool = poolWithRows([
      [
        {
          installation_id: INSTALLATION_ID,
          team_id: TEAM_ID,
          user_id: USER_ID,
          pkce_verifier: "verifier",
          redirect_target: "/apps/slack?project=abc",
        },
      ],
      [],
    ]);
    const routes = createMcpOAuthRoutes({ pool: pool as never });

    const res = await routes.oauthCallback(
      new Request("http://x/api/mcp/oauth/callback?state=state-123&code=code"),
      adminCtx,
    );

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      "https://ui.test/apps/slack?project=abc&mcp_oauth=failed&reason=installation_not_found",
    );
    expect(pool.calls[0]?.sql).toContain("DELETE FROM mcp_oauth_states");
    expect(pool.calls[1]?.sql).toContain("SELECT mi.id");
  });
});
