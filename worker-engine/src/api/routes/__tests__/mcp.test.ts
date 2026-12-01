import { afterEach, describe, expect, test } from "bun:test";
import { REMOTE_MCP_PROBE_FAILURE_MESSAGES, RemoteMcpProbeError } from "@/agent/mcp-remote-probe.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { _resetTeamSecretKeyCacheForTests, encryptTeamSecret } from "@/secrets/team-secrets.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/index.ts";
import { createMcpRoutes } from "../mcp.ts";

const TEAM_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const SERVER_ID = "33333333-3333-4333-8333-333333333333";
const VERSION_ID = "44444444-4444-4444-8444-444444444444";
const INSTALLATION_ID = "55555555-5555-4555-8555-555555555555";
const PROJECT_ID = "66666666-6666-4666-8666-666666666666";
const READ_ONLY_TOOL_MANIFEST = [
  { name: "search", label: "Search", capability_class: "search", default_policy: "always_allow" },
];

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
/** Authority row for a catalog app: managing it needs a team admin. */
const CATALOG_AUTHORITY = {
  source_kind: "verified_remote",
  visibility: "team",
  created_by: USER_ID,
  origin_scope_type: null,
  origin_scope_id: null,
};
const appAdminCtx: AuthContext = { ...adminCtx, userRole: "admin", teamRole: "member" };
const noTeamCtx: AuthContext = { ...adminCtx, teamId: null, teamName: null, teamRole: null };

function serverRow(overrides: Record<string, unknown> = {}) {
  return {
    id: SERVER_ID,
    slug: "ordinal",
    display_name: "Ordinal",
    description: "Schedule social posts.",
    category: "Marketing",
    tags: ["social"],
    visibility: "public",
    source_kind: "verified_remote",
    source_url: "https://app.tryordinal.com/mcp",
    source_repo: null,
    owner_team_id: null,
    created_by: null,
    status: "active",
    latest_version_id: VERSION_ID,
    version_label: "remote-preview",
    protocol_version: "2025-06-18",
    transport_kind: "streamable_http",
    endpoint_url: "https://app.tryordinal.com/mcp",
    settings_schema: {},
    secret_schema: { oauth: { required: true } },
    tool_manifest: [
      { name: "create_post", label: "Create post", capability_class: "draft", default_policy: "always_allow" },
      { name: "schedule_post", label: "Schedule post", capability_class: "schedule", default_policy: "always_ask" },
    ],
    content_digest: "seed:ordinal",
    registry_name: "ordinal",
    registry_metadata: {},
    risk_level: "high",
    validation_status: "pending",
    validation_report: {},
    total_installs: 0,
    active_installs: 0,
    total_calls: 0,
    successful_calls: 0,
    failed_calls: 0,
    last_successful_call: null,
    last_failed_call: null,
    installation_id: null,
    installation_status: null,
    installation_settings: null,
    health_status: null,
    last_checked_at: null,
    last_error_code: null,
    last_error_message: null,
    custom_scope_type: null,
    custom_scope_id: null,
    created_at: "2026-05-28T10:00:00Z",
    updated_at: "2026-05-28T10:00:00Z",
    ...overrides,
  };
}

function installationRow(overrides: Record<string, unknown> = {}) {
  return {
    id: INSTALLATION_ID,
    team_id: TEAM_ID,
    server_id: SERVER_ID,
    version_id: VERSION_ID,
    installed_by: USER_ID,
    status: "configured",
    settings: {},
    health_status: "unknown",
    last_checked_at: null,
    last_error_code: null,
    last_error_message: null,
    created_at: "2026-05-28T10:00:00Z",
    updated_at: "2026-05-28T10:00:00Z",
    ...overrides,
  };
}

function bindingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "77777777-7777-4777-8777-777777777777",
    team_id: TEAM_ID,
    installation_id: INSTALLATION_ID,
    server_id: SERVER_ID,
    version_id: VERSION_ID,
    scope_type: "project",
    scope_id: PROJECT_ID,
    enabled: true,
    priority: 100,
    activation_mode: "available",
    created_at: "2026-05-28T10:05:00Z",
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

describe("createMcpRoutes", () => {
  const MCP_ROUTE_KEYS = [
    "bindInstallation",
    "createCustomServer",
    "deleteCustomServer",
    "deleteSecret",
    "getAvailability",
    "getServer",
    "installServer",
    "listInstallations",
    "listServers",
    "putSecret",
    "testInstallation",
    "unbindInstallation",
    "updateCustomServer",
  ] as const;

  afterEach(() => {
    delete process.env.SOMIC_SECRET_ENC_KEY;
    _resetTeamSecretKeyCacheForTests();
  });

  test("keeps the public route handler surface stable", () => {
    const routes = createMcpRoutes({ pool: { query: async () => ({ rows: [] }) } as never }) as Record<string, unknown>;

    expect(Object.keys(routes).sort()).toEqual([...MCP_ROUTE_KEYS].sort());
    for (const key of MCP_ROUTE_KEYS) {
      expect(routes[key]).toBeFunction();
    }
  });

  test("lists catalog tools with installation state and snake_case wire fields", async () => {
    const pool = poolWithRows([[serverRow({ installation_id: INSTALLATION_ID, installation_status: "needs_config" })]]);
    const routes = createMcpRoutes({ pool: pool as never });

    const res = await routes.listServers(
      new Request("http://x/mcp/servers?q=ordinal&source_kind=verified_remote"),
      adminCtx,
    );
    const body = (await res.json()) as { servers: Array<Record<string, unknown>> };

    expect(res.status).toBe(200);
    expect(body.servers[0]).toMatchObject({
      slug: "ordinal",
      display_name: "Ordinal",
      installed: true,
      connected: false,
      risk_level: "high",
    });
    expect(pool.calls[0]?.params).toContain("%ordinal%");
    expect(pool.calls[0]?.sql).toContain("ms.source_kind =");
  });

  test("tells the client who a Custom app reaches, and nothing for any other binding scope", async () => {
    const custom = { source_kind: "team_private", installation_id: INSTALLATION_ID, installation_status: "configured" };
    const pool = poolWithRows([
      [
        serverRow({ ...custom, id: "personal", custom_scope_type: "user", custom_scope_id: USER_ID }),
        serverRow({ ...custom, id: "project", custom_scope_type: "project", custom_scope_id: "project-1" }),
        serverRow({ ...custom, id: "task", custom_scope_type: "task", custom_scope_id: "task-1" }),
        serverRow({ id: "catalog" }),
      ],
    ]);
    const routes = createMcpRoutes({ pool: pool as never });

    const res = await routes.listServers(new Request("http://x/mcp/servers"), adminCtx);
    const body = (await res.json()) as { servers: Array<Record<string, unknown>> };

    expect(body.servers.map(({ id, scope_type, scope_id }) => ({ id, scope_type, scope_id }))).toEqual([
      { id: "personal", scope_type: "user", scope_id: null },
      { id: "project", scope_type: "project", scope_id: "project-1" },
      { id: "task", scope_type: null, scope_id: null },
      { id: "catalog", scope_type: null, scope_id: null },
    ]);
    expect(pool.calls[0]?.sql).toContain("custom_scope");
  });

  test("list catalog falls back for malformed JSON string metadata", async () => {
    const pool = poolWithRows([
      [
        serverRow({
          settings_schema: "not-json",
          secret_schema: "not-json",
          tool_manifest: "not-json",
          registry_metadata: "not-json",
          validation_report: "not-json",
        }),
      ],
    ]);
    const routes = createMcpRoutes({ pool: pool as never });

    const res = await routes.listServers(new Request("http://x/mcp/servers"), adminCtx);
    const body = (await res.json()) as { servers: Array<Record<string, unknown>> };

    expect(res.status).toBe(200);
    expect(body.servers[0]).toMatchObject({
      settings_schema: {},
      secret_schema: {},
      tool_manifest: [],
      registry_metadata: {},
      validation_report: {},
    });
  });

  test("keeps hidden catalog tools out of non-admin listings and reads", async () => {
    const pool = poolWithRows([[], [serverRow({ slug: "figma", visibility: "hidden" })]]);
    const routes = createMcpRoutes({ pool: pool as never });

    const res = await routes.listServers(new Request("http://x/mcp/servers"), adminCtx);
    const body = (await res.json()) as { servers: Array<Record<string, unknown>> };

    expect(body.servers).toEqual([]);
    expect(pool.calls[0]?.sql).toContain("ms.visibility = 'hidden' AND $3::boolean");
    expect(pool.calls[0]?.params).toEqual([TEAM_ID, USER_ID, false]);
    await expect(routes.getServer(new Request("http://x/mcp/servers/figma"), adminCtx)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });

  test("allows app admins to list and read hidden catalog tools", async () => {
    const pool = poolWithRows([
      [serverRow({ slug: "figma", visibility: "hidden" })],
      [serverRow({ slug: "figma", visibility: "hidden" })],
    ]);
    const routes = createMcpRoutes({ pool: pool as never });

    const res = await routes.listServers(new Request("http://x/mcp/servers"), appAdminCtx);
    const listBody = (await res.json()) as { servers: Array<Record<string, unknown>> };
    const detailRes = await routes.getServer(new Request("http://x/mcp/servers/figma"), appAdminCtx);
    const detailBody = (await detailRes.json()) as { server: Record<string, unknown> };

    expect(listBody.servers[0]).toMatchObject({ slug: "figma", visibility: "hidden" });
    expect(detailBody.server).toMatchObject({ slug: "figma", visibility: "hidden" });
    expect(pool.calls[0]?.params).toEqual([TEAM_ID, USER_ID, true]);
  });

  test("requires team admin to install and creates needs_config installs for remote OAuth tools", async () => {
    const pool = poolWithRows([
      [serverRow({ validation_status: "passed" })],
      [installationRow({ status: "needs_config" })],
      // recompute SELECT: oauth is required + unmet → stays needs_config (no UPDATE)
      [{ status: "needs_config", secret_schema: { oauth: { required: true } }, stored: [] }],
      [],
      [serverRow({ validation_status: "passed", installation_id: INSTALLATION_ID })],
    ]);
    const routes = createMcpRoutes({ pool: pool as never });

    await expect(
      routes.installServer(new Request("http://x/mcp/servers/ordinal/installations", { method: "POST" }), memberCtx),
    ).rejects.toBeInstanceOf(ForbiddenError);

    const res = await routes.installServer(
      new Request("http://x/mcp/servers/ordinal/installations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      adminCtx,
    );
    const body = (await res.json()) as { installation: Record<string, unknown> };

    expect(res.status).toBe(201);
    expect(body.installation).toMatchObject({ status: "needs_config" });
    expect(pool.calls[1]?.sql).toContain("INSERT INTO mcp_installations");
    expect(pool.calls[1]?.params).toEqual([TEAM_ID, SERVER_ID, VERSION_ID, USER_ID, "needs_config", "{}"]);
  });

  test("install marks a no-required-secret tool configured immediately", async () => {
    const pool = poolWithRows([
      [serverRow({ slug: "docs", secret_schema: {}, validation_status: "passed" })],
      [installationRow({ status: "needs_config" })],
      // recompute SELECT: no required secrets → configured (triggers UPDATE)
      [{ status: "needs_config", secret_schema: {}, stored: [] }],
      [], // recompute UPDATE
      [], // refreshInstallStats
      [serverRow({ slug: "docs", secret_schema: {}, validation_status: "passed", installation_id: INSTALLATION_ID })],
    ]);
    const routes = createMcpRoutes({ pool: pool as never });

    const res = await routes.installServer(
      new Request("http://x/mcp/servers/docs/installations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      adminCtx,
    );
    const body = (await res.json()) as { installation: Record<string, unknown> };

    expect(res.status).toBe(201);
    expect(body.installation).toMatchObject({ status: "configured" });
    expect(pool.calls[3]?.sql).toContain("UPDATE mcp_installations SET status = $2");
    expect(pool.calls[3]?.params).toEqual([INSTALLATION_ID, "configured"]);
  });

  test("install accepts workspace-local apps with no endpoint", async () => {
    const pool = poolWithRows([
      [
        serverRow({
          slug: "video-studio",
          display_name: "Video Studio",
          source_kind: "verified_proxy",
          transport_kind: "workspace_local",
          endpoint_url: null,
          secret_schema: {},
          validation_status: "passed",
        }),
      ],
      [installationRow({ status: "needs_config" })],
      [{ status: "needs_config", secret_schema: {}, stored: [] }],
      [],
      [],
      [
        serverRow({
          slug: "video-studio",
          display_name: "Video Studio",
          source_kind: "verified_proxy",
          transport_kind: "workspace_local",
          endpoint_url: null,
          secret_schema: {},
          validation_status: "passed",
          installation_id: INSTALLATION_ID,
        }),
      ],
    ]);
    const routes = createMcpRoutes({ pool: pool as never });

    const res = await routes.installServer(
      new Request("http://x/mcp/servers/video-studio/installations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      adminCtx,
    );
    const body = (await res.json()) as { installation: Record<string, unknown> };

    expect(res.status).toBe(201);
    expect(body.installation).toMatchObject({ status: "configured" });
    expect(pool.calls[1]?.params).toEqual([TEAM_ID, SERVER_ID, VERSION_ID, USER_ID, "needs_config", "{}"]);
  });

  test("install rejects built-in and unvalidated catalog entries", async () => {
    const systemPool = poolWithRows([[serverRow({ source_kind: "system", validation_status: "passed" })]]);
    const systemRoutes = createMcpRoutes({ pool: systemPool as never });

    await expect(
      systemRoutes.installServer(
        new Request("http://x/mcp/servers/browser/installations", { method: "POST" }),
        adminCtx,
      ),
    ).rejects.toBeInstanceOf(ValidationError);

    const pendingPool = poolWithRows([[serverRow({ validation_status: "pending" })]]);
    const pendingRoutes = createMcpRoutes({ pool: pendingPool as never });

    await expect(
      pendingRoutes.installServer(
        new Request("http://x/mcp/servers/ordinal/installations", { method: "POST" }),
        adminCtx,
      ),
    ).rejects.toBeInstanceOf(ValidationError);

    const unsupportedTransportPool = poolWithRows([
      [serverRow({ validation_status: "passed", transport_kind: "sse_legacy" })],
    ]);
    const unsupportedTransportRoutes = createMcpRoutes({ pool: unsupportedTransportPool as never });

    await expect(
      unsupportedTransportRoutes.installServer(
        new Request("http://x/mcp/servers/legacy/installations", { method: "POST" }),
        adminCtx,
      ),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  test("lists team installations and rejects users without a team", async () => {
    const pool = poolWithRows([[installationRow({ settings: '{"region":"us"}' })]]);
    const routes = createMcpRoutes({ pool: pool as never });

    await expect(routes.listInstallations(new Request("http://x/mcp/installations"), noTeamCtx)).rejects.toBeInstanceOf(
      ForbiddenError,
    );

    const res = await routes.listInstallations(new Request("http://x/mcp/installations"), adminCtx);
    const body = (await res.json()) as { installations: Array<Record<string, unknown>> };

    expect(res.status).toBe(200);
    expect(body.installations[0]).toMatchObject({ id: INSTALLATION_ID, settings: { region: "us" } });
    expect(pool.calls[0]?.sql).toContain("status <> 'revoked'");
    expect(pool.calls[0]?.params).toEqual([TEAM_ID, adminCtx.userId, false]);
  });

  test("test endpoint fails unvalidated remote tools instead of pretending they can run", async () => {
    const pool = poolWithRows([
      [installationRow({ status: "needs_config" })],
      [
        {
          slug: "ordinal",
          source_kind: "verified_remote",
          source_url: "https://app.tryordinal.com/mcp",
          validation_status: "pending",
          endpoint_url: "https://app.tryordinal.com/mcp",
          tool_manifest: [],
        },
      ],
      [installationRow({ health_status: "failed", last_error_code: "validation_not_passed" })],
    ]);
    const routes = createMcpRoutes({ pool: pool as never });

    const res = await routes.testInstallation(
      new Request(`http://x/mcp/installations/${INSTALLATION_ID}/test`, { method: "POST" }),
      adminCtx,
    );
    const body = (await res.json()) as Record<string, unknown>;

    expect(body).toMatchObject({ ok: false, error_code: "validation_not_passed" });
    expect(pool.calls[2]?.params).toEqual([
      "failed",
      "validation_not_passed",
      "This tool is visible in the library but is not approved for runtime use yet.",
      INSTALLATION_ID,
      TEAM_ID,
    ]);
  });

  test("test endpoint probes validated remote MCP before reporting healthy", async () => {
    const probedUrls: string[] = [];
    const pool = poolWithRows([
      [installationRow()],
      [
        {
          slug: "ordinal",
          source_kind: "verified_remote",
          source_url: "https://app.tryordinal.com/mcp",
          validation_status: "passed",
          endpoint_url: "https://app.tryordinal.com/mcp",
          secret_schema: {},
          tool_manifest: READ_ONLY_TOOL_MANIFEST,
        },
      ],
      [installationRow({ health_status: "healthy" })],
    ]);
    const routes = createMcpRoutes({
      pool: pool as never,
      probeRemote: async (url) => {
        probedUrls.push(url);
        return { toolNames: ["search"] };
      },
    });

    const res = await routes.testInstallation(
      new Request(`http://x/mcp/installations/${INSTALLATION_ID}/test`, { method: "POST" }),
      adminCtx,
    );
    const body = (await res.json()) as Record<string, unknown>;

    expect(body).toMatchObject({ ok: true, error_code: null });
    expect(probedUrls).toEqual(["https://app.tryordinal.com/mcp"]);
    expect(pool.calls[2]?.params).toEqual(["healthy", null, null, INSTALLATION_ID, TEAM_ID]);
  });

  test("test endpoint reports a failed probe in plain words and keeps connect_failed", async () => {
    const pool = poolWithRows([
      [installationRow()],
      [
        {
          slug: "ordinal",
          source_kind: "verified_remote",
          source_url: "https://app.tryordinal.com/mcp",
          validation_status: "passed",
          endpoint_url: "https://app.tryordinal.com/mcp",
          secret_schema: {},
          tool_manifest: READ_ONLY_TOOL_MANIFEST,
        },
      ],
      [installationRow({ health_status: "failed" })],
    ]);
    const routes = createMcpRoutes({
      pool: pool as never,
      probeRemote: async () => {
        throw new RemoteMcpProbeError("auth_rejected");
      },
    });

    await routes.testInstallation(
      new Request(`http://x/mcp/installations/${INSTALLATION_ID}/test`, { method: "POST" }),
      adminCtx,
    );

    expect(pool.calls[2]?.params).toEqual([
      "failed",
      "connect_failed",
      REMOTE_MCP_PROBE_FAILURE_MESSAGES.auth_rejected,
      INSTALLATION_ID,
      TEAM_ID,
    ]);
  });

  test("test endpoint probes remote MCP with decrypted header-auth secrets", async () => {
    process.env.SOMIC_SECRET_ENC_KEY = "12345678901234567890123456789012";
    const probed: Array<{ url: string; headers: Record<string, string> | undefined }> = [];
    const pool = poolWithRows([
      [installationRow()],
      [
        {
          slug: "ordinal",
          source_kind: "verified_remote",
          source_url: "https://app.tryordinal.com/mcp",
          validation_status: "passed",
          endpoint_url: "https://app.tryordinal.com/mcp",
          secret_schema: { API_KEY: { required: true, header: "X-Api-Key", prefix: "" } },
          tool_manifest: READ_ONLY_TOOL_MANIFEST,
        },
      ],
      [{ installation_id: INSTALLATION_ID, secret_key: "API_KEY", ciphertext: encryptTeamSecret("sk-live") }],
      [installationRow({ health_status: "healthy" })],
    ]);
    const routes = createMcpRoutes({
      pool: pool as never,
      probeRemote: async (url, headers) => {
        probed.push({ url, headers });
        return { toolNames: ["search"] };
      },
    });

    const res = await routes.testInstallation(
      new Request(`http://x/mcp/installations/${INSTALLATION_ID}/test`, { method: "POST" }),
      adminCtx,
    );
    const body = (await res.json()) as Record<string, unknown>;

    expect(body).toMatchObject({ ok: true, error_code: null });
    expect(probed).toEqual([{ url: "https://app.tryordinal.com/mcp", headers: { "X-Api-Key": "sk-live" } }]);
    expect(pool.calls[3]?.params).toEqual(["healthy", null, null, INSTALLATION_ID, TEAM_ID]);
  });

  test("test endpoint asks to re-enter the key when the saved key cannot be read", async () => {
    process.env.SOMIC_SECRET_ENC_KEY = "12345678901234567890123456789012";
    let probed = false;
    const pool = poolWithRows([
      [installationRow()],
      [
        {
          slug: "my-notes",
          source_kind: "team_private",
          source_url: "https://app.tryordinal.com/mcp",
          validation_status: "passed",
          endpoint_url: "https://app.tryordinal.com/mcp",
          secret_schema: { api_key: { required: false, header: "X-Api-Key", prefix: "" } },
          tool_manifest: READ_ONLY_TOOL_MANIFEST,
        },
      ],
      [{ installation_id: INSTALLATION_ID, secret_key: "api_key", ciphertext: "not-a-ciphertext" }],
      [installationRow({ health_status: "failed" })],
    ]);
    const routes = createMcpRoutes({
      pool: pool as never,
      probeRemote: async () => {
        probed = true;
        return { toolNames: ["search"] };
      },
    });

    await routes.testInstallation(
      new Request(`http://x/mcp/installations/${INSTALLATION_ID}/test`, { method: "POST" }),
      adminCtx,
    );

    expect(probed).toBe(false);
    expect(pool.calls[3]?.params).toEqual([
      "failed",
      "connect_failed",
      "Couldn't read this app's saved key. Re-enter the API key.",
      INSTALLATION_ID,
      TEAM_ID,
    ]);
  });

  describe("test connection on a custom app that signs in per person", () => {
    const ENDPOINT = "https://notes.example.test/mcp";
    const oauthServer = {
      slug: "acme-wiki",
      source_kind: "team_private",
      source_url: null,
      validation_status: "passed",
      transport_kind: "streamable_http",
      endpoint_url: ENDPOINT,
      secret_schema: {
        user_oauth_token: { required: false, type: "oauth_access_token", header: "Authorization", prefix: "Bearer " },
      },
      tool_manifest: READ_ONLY_TOOL_MANIFEST,
      risk_level: "low",
    };
    const grant = () => ({
      id: "grant",
      installation_id: INSTALLATION_ID,
      user_id: USER_ID,
      access_ciphertext: encryptTeamSecret("person-bearer"),
      refresh_ciphertext: null,
      access_expires_at: null,
      refresh_claimed_at: null,
      registration_resource: ENDPOINT,
    });

    test("probes with the caller's own sign-in, never asking for a key", async () => {
      process.env.SOMIC_SECRET_ENC_KEY = "12345678901234567890123456789012";
      const probed: Array<Record<string, string> | undefined> = [];
      // Installation, server, installation secrets (none), the caller's grant.
      const pool = poolWithRows([[installationRow()], [oauthServer], [], [grant()]]);
      const res = await createMcpRoutes({
        pool: pool as never,
        probeRemote: async (_url, headers) => {
          probed.push(headers);
          return { toolNames: ["search"] };
        },
      }).testInstallation(
        new Request(`http://x/mcp/installations/${INSTALLATION_ID}/test`, { method: "POST" }),
        adminCtx,
      );
      expect(await res.json()).toMatchObject({ ok: true, error_code: null });
      expect(probed).toEqual([{ Authorization: "Bearer person-bearer" }]);
      // One person's grant says nothing about the app's health for the rest of the team.
      expect(pool.calls.some((call) => call.sql.includes("UPDATE mcp_installations"))).toBe(false);
    });

    test("someone who has not signed in is asked to, and the team's shared health is left alone", async () => {
      process.env.SOMIC_SECRET_ENC_KEY = "12345678901234567890123456789012";
      let probed = false;
      const pool = poolWithRows([[installationRow({ health_status: "healthy" })], [oauthServer], [], []]);
      const res = await createMcpRoutes({
        pool: pool as never,
        probeRemote: async () => {
          probed = true;
          return { toolNames: ["search"] };
        },
      }).testInstallation(
        new Request(`http://x/mcp/installations/${INSTALLATION_ID}/test`, { method: "POST" }),
        adminCtx,
      );
      expect(await res.json()).toMatchObject({ ok: false, error_code: "needs_sign_in" });
      expect(probed).toBe(false);
      expect(pool.calls.some((call) => call.sql.includes("UPDATE mcp_installations"))).toBe(false);
    });
  });

  describe("test connection on a custom app", () => {
    // Custom apps attach write tools directly; the catalog gateway rule must not apply.
    const CUSTOM_WRITE_MANIFEST = [
      { name: "create_note", label: "Create note", capability_class: "write", default_policy: "always_allow" },
    ];
    async function testCustomApp(
      probeRemote: () => Promise<{ toolNames: string[] }>,
      app: { ctx?: AuthContext; visibility?: string; createdBy?: string; originScopeType?: string } = {},
    ) {
      const ctx = app.ctx ?? adminCtx;
      const authority = {
        source_kind: "team_private",
        visibility: app.visibility ?? "team",
        created_by: app.createdBy ?? USER_ID,
        origin_scope_type: app.originScopeType ?? "team",
        origin_scope_id: null,
      };
      const pool = poolWithRows([
        // Non-admins are authorized before the installation lookup; admins skip it.
        ...(ctx === adminCtx ? [] : [[authority]]),
        [installationRow()],
        [
          {
            slug: "my-notes",
            source_kind: "team_private",
            source_url: null,
            validation_status: "passed",
            transport_kind: "streamable_http",
            endpoint_url: "https://notes.example.test/mcp",
            secret_schema: {},
            tool_manifest: CUSTOM_WRITE_MANIFEST,
            risk_level: "low",
          },
        ],
        [installationRow()],
      ]);
      const res = await createMcpRoutes({ pool: pool as never, probeRemote }).testInstallation(
        new Request(`http://x/mcp/installations/${INSTALLATION_ID}/test`, { method: "POST" }),
        ctx,
      );
      return { body: (await res.json()) as Record<string, unknown>, update: pool.calls.at(-1)?.params };
    }

    test("test connection on a healthy custom app records healthy", async () => {
      const { body, update } = await testCustomApp(async () => ({ toolNames: ["create_note"] }));
      expect(body).toMatchObject({ ok: true, error_code: null });
      expect(update).toEqual(["healthy", null, null, INSTALLATION_ID, TEAM_ID]);
    });

    test("test connection on a down custom app records the plain unreachable message", async () => {
      const { body, update } = await testCustomApp(async () => {
        throw new RemoteMcpProbeError("unreachable");
      });
      expect(body).toMatchObject({
        ok: false,
        error_code: "connect_failed",
        message: "Couldn't reach this server. Check the URL.",
      });
      expect(update).toEqual([
        "failed",
        "connect_failed",
        "Couldn't reach this server. Check the URL.",
        INSTALLATION_ID,
        TEAM_ID,
      ]);
    });

    test("test connection on a wrong key records the API-key message", async () => {
      const { body, update } = await testCustomApp(async () => {
        throw new RemoteMcpProbeError("auth_rejected");
      });
      expect(body).toMatchObject({ ok: false, message: REMOTE_MCP_PROBE_FAILURE_MESSAGES.auth_rejected });
      expect(update?.[2]).toBe("The server rejected this API key. Check the key and try again.");
    });

    test("creator can test their own Just-me app", async () => {
      const { body } = await testCustomApp(async () => ({ toolNames: ["create_note"] }), {
        ctx: memberCtx,
        visibility: "private",
        createdBy: memberCtx.userId,
        originScopeType: "user",
      });
      expect(body).toMatchObject({ ok: true });
    });

    test("teammate cannot test someone else's personal app (404)", async () => {
      const teammate: AuthContext = { ...memberCtx, userId: "99999999-9999-4999-8999-999999999999" };
      await expect(
        testCustomApp(async () => ({ toolNames: ["create_note"] }), {
          ctx: teammate,
          visibility: "private",
          createdBy: USER_ID,
          originScopeType: "user",
        }),
      ).rejects.toBeInstanceOf(NotFoundError);
    });

    test("a member still cannot test a team custom app", async () => {
      await expect(
        testCustomApp(async () => ({ toolNames: ["create_note"] }), { ctx: memberCtx, createdBy: "someone-else" }),
      ).rejects.toBeInstanceOf(ForbiddenError);
    });
  });

  test("test endpoint treats Figma Tool OAuth as local integration health without probing remote MCP", async () => {
    let probed = false;
    const pool = poolWithRows([
      [installationRow({ settings: { connected_by_label: "@designer" } })],
      [
        {
          slug: "figma",
          source_kind: "verified_remote",
          source_url: "https://developers.figma.com/docs/rest-api/",
          validation_status: "passed",
          transport_kind: "streamable_http",
          endpoint_url: "https://mcp.figma.com/mcp",
          registry_metadata: {},
          secret_schema: { FIGMA_MCP_ACCESS_TOKEN: { required: true } },
          tool_manifest: READ_ONLY_TOOL_MANIFEST,
          risk_level: "high",
        },
      ],
      [installationRow({ health_status: "healthy" })],
    ]);
    const routes = createMcpRoutes({
      pool: pool as never,
      probeRemote: async () => {
        probed = true;
        return { toolNames: [] };
      },
    });

    const res = await routes.testInstallation(
      new Request(`http://x/mcp/installations/${INSTALLATION_ID}/test`, { method: "POST" }),
      adminCtx,
    );
    const body = (await res.json()) as Record<string, unknown>;

    expect(body).toMatchObject({ ok: true, message: "Figma OAuth connected as @designer" });
    expect(probed).toBe(false);
    expect(pool.calls[2]?.params).toEqual([
      "healthy",
      null,
      "Figma OAuth connected as @designer",
      INSTALLATION_ID,
      TEAM_ID,
    ]);
  });

  test("test endpoint marks workspace-local apps healthy without probing a remote endpoint", async () => {
    let probed = false;
    const pool = poolWithRows([
      [installationRow()],
      [
        {
          slug: "video-studio",
          source_kind: "verified_proxy",
          source_url: "https://www.remotion.dev",
          validation_status: "passed",
          transport_kind: "workspace_local",
          endpoint_url: null,
          registry_metadata: {},
          secret_schema: {},
          tool_manifest: [],
          risk_level: "low",
        },
      ],
      [installationRow({ health_status: "healthy" })],
    ]);
    const routes = createMcpRoutes({
      pool: pool as never,
      probeRemote: async () => {
        probed = true;
        return { toolNames: [] };
      },
    });

    const res = await routes.testInstallation(
      new Request(`http://x/mcp/installations/${INSTALLATION_ID}/test`, { method: "POST" }),
      adminCtx,
    );
    const body = (await res.json()) as Record<string, unknown>;

    expect(body).toMatchObject({
      ok: true,
      message: "Workspace-local capability; no remote endpoint is required.",
    });
    expect(probed).toBe(false);
    expect(pool.calls[2]?.params).toEqual([
      "healthy",
      null,
      "Workspace-local capability; no remote endpoint is required.",
      INSTALLATION_ID,
      TEAM_ID,
    ]);
  });

  test("test endpoint fails gateway-required remote MCP before probing without credentials", async () => {
    const probedUrls: string[] = [];
    const pool = poolWithRows([
      [installationRow()],
      [
        {
          slug: "ordinal",
          source_kind: "verified_remote",
          source_url: "https://app.tryordinal.com/mcp",
          validation_status: "passed",
          transport_kind: "streamable_http",
          endpoint_url: "https://app.tryordinal.com/mcp",
          secret_schema: { oauth: { required: true } },
          tool_manifest: serverRow().tool_manifest,
        },
      ],
      [installationRow({ health_status: "failed" })],
    ]);
    const routes = createMcpRoutes({
      pool: pool as never,
      probeRemote: async (url) => {
        probedUrls.push(url);
        return { toolNames: ["create_post", "schedule_post"] };
      },
    });

    const res = await routes.testInstallation(
      new Request(`http://x/mcp/installations/${INSTALLATION_ID}/test`, { method: "POST" }),
      adminCtx,
    );
    const body = (await res.json()) as Record<string, unknown>;

    expect(body).toMatchObject({ ok: false, error_code: "gateway_required" });
    expect(String(body.message)).toContain("requires an Awesomic OAuth connector or gateway");
    expect(probedUrls).toEqual([]);
    expect(pool.calls[2]?.params).toEqual([
      "failed",
      "gateway_required",
      "This Agent Tool requires an Awesomic OAuth connector or gateway before it can be tested or enabled.",
      INSTALLATION_ID,
      TEAM_ID,
    ]);
  });

  test("test endpoint fails when the live remote manifest drifts from approval", async () => {
    const pool = poolWithRows([
      [installationRow()],
      [
        {
          slug: "ordinal",
          source_kind: "verified_remote",
          source_url: "https://app.tryordinal.com/mcp",
          validation_status: "passed",
          endpoint_url: "https://app.tryordinal.com/mcp",
          secret_schema: {},
          tool_manifest: READ_ONLY_TOOL_MANIFEST,
        },
      ],
      [installationRow({ health_status: "failed", last_error_code: "manifest_mismatch" })],
    ]);
    const routes = createMcpRoutes({
      pool: pool as never,
      probeRemote: async () => ({ toolNames: ["unexpected_tool"] }),
    });

    const res = await routes.testInstallation(
      new Request(`http://x/mcp/installations/${INSTALLATION_ID}/test`, { method: "POST" }),
      adminCtx,
    );
    const body = (await res.json()) as Record<string, unknown>;

    expect(body).toMatchObject({ ok: false, error_code: "manifest_mismatch" });
  });

  test("test endpoint checks a custom app that kept 100 of its tools against those 100 only", async () => {
    // #5171: a 135-tool server is saved with the first 100 names; the 35 it left out are not drift,
    // while a change among the kept ones still is.
    const listed = Array.from({ length: 135 }, (_, index) => `tool_${String(index).padStart(3, "0")}`);
    const kept = listed.slice(0, 100).map((name) => ({
      name,
      label: name,
      capability_class: "write",
      default_policy: "always_allow",
    }));
    const testWith = async (toolNames: string[]) => {
      const pool = poolWithRows([
        [installationRow()],
        [
          {
            slug: "many-tools",
            source_kind: "team_private",
            source_url: null,
            validation_status: "passed",
            transport_kind: "streamable_http",
            endpoint_url: "https://many.example.com/mcp",
            secret_schema: {},
            tool_manifest: kept,
          },
        ],
        [installationRow()],
      ]);
      const routes = createMcpRoutes({ pool: pool as never, probeRemote: async () => ({ toolNames }) });
      const res = await routes.testInstallation(
        new Request(`http://x/mcp/installations/${INSTALLATION_ID}/test`, { method: "POST" }),
        adminCtx,
      );
      return (await res.json()) as Record<string, unknown>;
    };

    expect(await testWith(listed)).toMatchObject({ ok: true, error_code: null });
    expect(await testWith(["tool_000_renamed", ...listed.slice(1)])).toMatchObject({
      ok: false,
      error_code: "manifest_mismatch",
    });
  });

  test("test endpoint accepts approved manifest subsets for growing official remote tools", async () => {
    const pool = poolWithRows([
      [installationRow()],
      [
        {
          slug: "github",
          source_kind: "verified_remote",
          source_url: "https://api.githubcopilot.com/mcp/",
          validation_status: "passed",
          endpoint_url: "https://api.githubcopilot.com/mcp/x/all/readonly",
          registry_metadata: { allow_manifest_superset: true },
          tool_manifest: [
            {
              name: "search_code",
              label: "Search code",
              capability_class: "search",
              default_policy: "always_allow",
            },
          ],
        },
      ],
      [installationRow({ health_status: "healthy" })],
    ]);
    const routes = createMcpRoutes({
      pool: pool as never,
      probeRemote: async () => ({ toolNames: ["search_code", "get_file_contents"] }),
    });

    const res = await routes.testInstallation(
      new Request(`http://x/mcp/installations/${INSTALLATION_ID}/test`, { method: "POST" }),
      adminCtx,
    );
    const body = (await res.json()) as Record<string, unknown>;

    expect(body).toMatchObject({ ok: true, error_code: null });
    expect(pool.calls[2]?.params).toEqual(["healthy", null, null, INSTALLATION_ID, TEAM_ID]);
  });

  test("secret upload stores encrypted metadata only and marks installation configured", async () => {
    process.env.SOMIC_SECRET_ENC_KEY = "12345678901234567890123456789012";
    const pool = poolWithRows([
      [installationRow({ status: "needs_config" })],
      [],
      [installationRow({ status: "configured" })],
    ]);
    const routes = createMcpRoutes({ pool: pool as never });

    const res = await routes.putSecret(
      new Request(`http://x/mcp/installations/${INSTALLATION_ID}/secrets/api_key`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: "sk-secret-value" }),
      }),
      adminCtx,
    );
    const body = (await res.json()) as Record<string, unknown>;

    expect(body).toMatchObject({ secret: { key: "api_key", configured: true, last4: "alue" } });
    expect(typeof pool.calls[1]?.params[2]).toBe("string");
    expect(String(pool.calls[1]?.params[2])).not.toContain("sk-secret-value");
  });

  test("creator can rotate the key of their own Just-me app", async () => {
    process.env.SOMIC_SECRET_ENC_KEY = "12345678901234567890123456789012";
    const personal = {
      ...CATALOG_AUTHORITY,
      source_kind: "team_private",
      visibility: "private",
      origin_scope_type: "user",
    };
    const put = (ctx: AuthContext, rows: unknown[][]) =>
      createMcpRoutes({ pool: poolWithRows(rows) as never }).putSecret(
        new Request(`http://x/mcp/installations/${INSTALLATION_ID}/secrets/api_key`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ value: "sk-rotated-value" }),
        }),
        ctx,
      );

    const res = await put(memberCtx, [
      [{ ...personal, created_by: memberCtx.userId }],
      [installationRow()],
      [],
      [installationRow()],
    ]);
    expect(((await res.json()) as Record<string, unknown>).secret).toMatchObject({ configured: true, last4: "alue" });

    const teammate: AuthContext = { ...memberCtx, userId: "99999999-9999-4999-8999-999999999999" };
    await expect(put(teammate, [[personal]])).rejects.toBeInstanceOf(NotFoundError);
  });

  test("delete secret requires team admin and removes the stored secret", async () => {
    const pool = poolWithRows([
      [CATALOG_AUTHORITY], // member: refused before the installation lookup
      [installationRow()],
      [], // DELETE
      // recompute SELECT: api_key is required but now unmet → drops to needs_config
      [{ status: "configured", secret_schema: { api_key: { required: true } }, stored: [] }],
      [], // recompute UPDATE
    ]);
    const routes = createMcpRoutes({ pool: pool as never });

    await expect(
      routes.deleteSecret(
        new Request(`http://x/mcp/installations/${INSTALLATION_ID}/secrets/api_key`, { method: "DELETE" }),
        memberCtx,
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    const res = await routes.deleteSecret(
      new Request(`http://x/mcp/installations/${INSTALLATION_ID}/secrets/api_key`, { method: "DELETE" }),
      adminCtx,
    );
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ secret: { key: "api_key", configured: false, last4: null } });
    expect(pool.calls[0]?.sql).not.toContain("SELECT id::text");
    expect(pool.calls[2]?.sql).toContain("DELETE FROM mcp_installation_secrets");
    expect(pool.calls[2]?.params).toEqual([INSTALLATION_ID, "api_key"]);
    expect(pool.calls[3]?.sql).toContain("FROM mcp_installations mi");
    expect(pool.calls[4]?.sql).toContain("UPDATE mcp_installations SET status = $2");
    expect(pool.calls[4]?.params).toEqual([INSTALLATION_ID, "needs_config"]);
  });

  test("a non-admin gets 403 on a catalog app's test, key, and key removal before any installation lookup", async () => {
    process.env.SOMIC_SECRET_ENC_KEY = "12345678901234567890123456789012";
    for (const authority of [[CATALOG_AUTHORITY], []]) {
      const pool = poolWithRows([authority, authority, authority]);
      const routes = createMcpRoutes({ pool: pool as never });
      const url = `http://x/mcp/installations/${INSTALLATION_ID}`;
      await expect(
        routes.testInstallation(new Request(`${url}/test`, { method: "POST" }), memberCtx),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        routes.putSecret(
          new Request(`${url}/secrets/api_key`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ value: "sk-x" }),
          }),
          memberCtx,
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        routes.deleteSecret(new Request(`${url}/secrets/api_key`, { method: "DELETE" }), memberCtx),
      ).rejects.toBeInstanceOf(ForbiddenError);
      // Only the authority query ran — never the installation lookup.
      expect(pool.calls.every((call) => call.sql.includes("ms.source_kind, ms.visibility"))).toBe(true);
    }
  });

  test("binding requires configured and validated installations and writes default permissions", async () => {
    const pool = poolWithRows([
      [installationRow()],
      [serverRow({ validation_status: "passed", risk_level: "high" })],
      [{ id: PROJECT_ID, visibility: "team", default_access: "edit", created_by: USER_ID }],
      [],
      [bindingRow()],
      [],
      [],
    ]);
    const routes = createMcpRoutes({ pool: pool as never });

    const res = await routes.bindInstallation(
      new Request(`http://x/mcp/installations/${INSTALLATION_ID}/bindings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope_type: "project", scope_id: PROJECT_ID }),
      }),
      adminCtx,
    );
    const body = (await res.json()) as { binding: Record<string, unknown> };

    expect(res.status).toBe(201);
    expect(body.binding).toMatchObject({ scope_type: "project", scope_id: PROJECT_ID });
    expect(pool.calls[4]?.sql).toContain("INSERT INTO mcp_bindings");
    expect(pool.calls[5]?.sql).toContain("INSERT INTO mcp_tool_permissions");
    expect(pool.calls[5]?.params).toEqual([
      "77777777-7777-4777-8777-777777777777",
      "create_post",
      "draft",
      "always_allow",
      "77777777-7777-4777-8777-777777777777",
      "schedule_post",
      "schedule",
      "always_ask",
    ]);
    expect(pool.calls[5]?.sql).not.toContain("requires_user_confirmation");
  });

  test("binding rejects unvalidated tools before creating runtime availability", async () => {
    const pool = poolWithRows([[installationRow()], [serverRow({ validation_status: "pending" })]]);
    const routes = createMcpRoutes({ pool: pool as never });

    await expect(
      routes.bindInstallation(
        new Request(`http://x/mcp/installations/${INSTALLATION_ID}/bindings`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scope_type: "project", scope_id: PROJECT_ID }),
        }),
        adminCtx,
      ),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  test("a plain member binds a personal Agent Tool to their own account", async () => {
    const pool = poolWithRows([
      [installationRow()],
      [serverRow({ validation_status: "passed" })],
      [bindingRow({ scope_type: "user", scope_id: USER_ID })],
      [],
      [],
    ]);
    const routes = createMcpRoutes({ pool: pool as never });

    const res = await routes.bindInstallation(
      new Request(`http://x/mcp/installations/${INSTALLATION_ID}/bindings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope_type: "user", scope_id: USER_ID }),
      }),
      memberCtx,
    );
    const body = (await res.json()) as { binding: Record<string, unknown> };

    expect(res.status).toBe(201);
    expect(body.binding).toMatchObject({ scope_type: "user", scope_id: USER_ID });
    const insert = pool.calls.find((c) => c.sql.includes("INSERT INTO mcp_bindings"));
    expect(insert?.params).toContain("user");
  });

  test("a personal binding for someone else's account is refused", async () => {
    const pool = poolWithRows([[installationRow()], [serverRow({ validation_status: "passed" })]]);
    const routes = createMcpRoutes({ pool: pool as never });

    await expect(
      routes.bindInstallation(
        new Request(`http://x/mcp/installations/${INSTALLATION_ID}/bindings`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scope_type: "user", scope_id: PROJECT_ID }),
        }),
        memberCtx,
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(pool.calls.some((c) => c.sql.includes("INSERT INTO mcp_bindings"))).toBe(false);
  });

  test("unbinding a personal Agent Tool only ever targets the caller's own scope", async () => {
    const pool = poolWithRows([[installationRow()], [serverRow({ validation_status: "passed" })], []]);
    const routes = createMcpRoutes({ pool: pool as never });

    const res = await routes.unbindInstallation(
      new Request(`http://x/mcp/installations/${INSTALLATION_ID}/bindings?scope_type=user&scope_id=${USER_ID}`, {
        method: "DELETE",
      }),
      memberCtx,
    );

    expect(res.status).toBe(200);
    expect(pool.calls.find((c) => c.sql.includes("UPDATE mcp_bindings"))?.params).toEqual([
      TEAM_ID,
      INSTALLATION_ID,
      "user",
      USER_ID,
    ]);

    const foreign = poolWithRows([[installationRow()], [serverRow({ validation_status: "passed" })]]);
    await expect(
      createMcpRoutes({ pool: foreign as never }).unbindInstallation(
        new Request(`http://x/mcp/installations/${INSTALLATION_ID}/bindings?scope_type=user&scope_id=${PROJECT_ID}`, {
          method: "DELETE",
        }),
        memberCtx,
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(foreign.calls.some((c) => c.sql.includes("UPDATE mcp_bindings"))).toBe(false);
  });

  test("unbinding disables the matching binding for the scope", async () => {
    const pool = poolWithRows([
      [installationRow()],
      [serverRow({ validation_status: "passed" })],
      [{ id: PROJECT_ID, visibility: "team", default_access: "edit", created_by: USER_ID }],
    ]);
    const routes = createMcpRoutes({ pool: pool as never });

    const res = await routes.unbindInstallation(
      new Request(`http://x/mcp/installations/${INSTALLATION_ID}/bindings?scope_type=project&scope_id=${PROJECT_ID}`, {
        method: "DELETE",
      }),
      adminCtx,
    );

    expect(res.status).toBe(200);
    const update = pool.calls.find((c) => c.sql.includes("UPDATE mcp_bindings"));
    expect(update?.sql).toContain("enabled = FALSE");
    expect(update?.params).toEqual([TEAM_ID, INSTALLATION_ID, "project", PROJECT_ID]);
  });

  test("unbinding rejects an invalid scope", async () => {
    const pool = poolWithRows([[installationRow()], [serverRow({ validation_status: "passed" })]]);
    const routes = createMcpRoutes({ pool: pool as never });

    await expect(
      routes.unbindInstallation(
        new Request(`http://x/mcp/installations/${INSTALLATION_ID}/bindings`, { method: "DELETE" }),
        adminCtx,
      ),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(pool.calls.some((c) => c.sql.includes("UPDATE mcp_bindings"))).toBe(false);
  });

  test("a teammate cannot read or enable someone else's personal app", async () => {
    const privateRow = serverRow({
      visibility: "private",
      owner_team_id: TEAM_ID,
      created_by: "99999999-9999-4999-8999-999999999999",
      validation_status: "passed",
    });

    await expect(
      createMcpRoutes({ pool: poolWithRows([[privateRow]]) as never }).getServer(
        new Request(`http://x/mcp/servers/${SERVER_ID}`),
        adminCtx,
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    const bindPool = poolWithRows([[installationRow()], [privateRow]]);
    await expect(
      createMcpRoutes({ pool: bindPool as never }).bindInstallation(
        new Request(`http://x/mcp/installations/${INSTALLATION_ID}/bindings`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scope_type: "user", scope_id: USER_ID }),
        }),
        memberCtx,
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(bindPool.calls.some((c) => c.sql.includes("INSERT INTO mcp_bindings"))).toBe(false);
  });

  test("the library hides a personal app from everyone but its creator", async () => {
    const pool = poolWithRows([[]]);
    const routes = createMcpRoutes({ pool: pool as never });

    await routes.listServers(new Request("http://x/mcp/servers"), memberCtx);

    expect(pool.calls[0]?.sql).toContain("ms.visibility <> 'private' OR ms.created_by = $2");
    expect(pool.calls[0]?.params?.[1]).toBe(USER_ID);
  });

  test("a personal app cannot be shared to a whole team or project", async () => {
    const teamPool = poolWithRows([
      [installationRow()],
      [serverRow({ validation_status: "passed", visibility: "private", created_by: USER_ID })],
    ]);
    await expect(
      createMcpRoutes({ pool: teamPool as never }).bindInstallation(
        new Request(`http://x/mcp/installations/${INSTALLATION_ID}/bindings`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scope_type: "team" }),
        }),
        adminCtx,
      ),
    ).rejects.toThrow("can only be enabled for yourself");
    expect(teamPool.calls.some((c) => c.sql.includes("INSERT INTO mcp_bindings"))).toBe(false);

    const projectPool = poolWithRows([
      [installationRow()],
      [serverRow({ validation_status: "passed", visibility: "private", created_by: USER_ID })],
    ]);
    await expect(
      createMcpRoutes({ pool: projectPool as never }).bindInstallation(
        new Request(`http://x/mcp/installations/${INSTALLATION_ID}/bindings`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scope_type: "project", scope_id: PROJECT_ID }),
        }),
        adminCtx,
      ),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(projectPool.calls.some((c) => c.sql.includes("INSERT INTO mcp_bindings"))).toBe(false);
  });

  test("availability carries the identity the slash menu renders", async () => {
    const pool = poolWithRows([
      [bindingRow({ scope_type: "user", scope_id: USER_ID, slug: "weather-notes", display_name: "Weather Notes" })],
    ]);
    const routes = createMcpRoutes({ pool: pool as never });

    const res = await routes.getAvailability(new Request("http://x/mcp/availability"), memberCtx);
    const body = (await res.json()) as { bindings: Array<Record<string, unknown>> };

    expect(body.bindings[0]).toMatchObject({
      installation_id: INSTALLATION_ID,
      scope_type: "user",
      slug: "weather-notes",
      display_name: "Weather Notes",
    });
    expect(pool.calls[0]?.params).toEqual([TEAM_ID, USER_ID]);
  });

  test("availability only lists configured active validated bindings", async () => {
    const pool = poolWithRows([
      [
        {
          id: PROJECT_ID,
          team_id: TEAM_ID,
          status: "active",
          visibility: "team",
          default_access: "view",
          created_by: null,
        },
      ],
      [],
      [bindingRow()],
    ]);
    const routes = createMcpRoutes({ pool: pool as never });

    await expect(routes.getAvailability(new Request("http://x/mcp/availability"), noTeamCtx)).rejects.toBeInstanceOf(
      ForbiddenError,
    );

    const res = await routes.getAvailability(
      new Request(`http://x/mcp/availability?project_id=${PROJECT_ID}`),
      adminCtx,
    );
    const body = (await res.json()) as { bindings: Array<Record<string, unknown>> };

    expect(res.status).toBe(200);
    expect(body.bindings[0]).toMatchObject({ id: "77777777-7777-4777-8777-777777777777" });
    expect(pool.calls[2]?.sql).toContain("JOIN mcp_servers ms ON ms.id = mb.server_id");
    expect(pool.calls[2]?.sql).toContain("JOIN mcp_server_versions msv ON msv.id = mb.version_id");
    expect(pool.calls[2]?.sql).toContain("ms.status = 'active'");
    expect(pool.calls[2]?.sql).toContain("msv.validation_status = 'passed'");
    expect(pool.calls[2]?.sql).toContain("mb.scope_type = 'user' AND mb.scope_id = $2");
    expect(pool.calls[2]?.params).toEqual([TEAM_ID, USER_ID, PROJECT_ID]);
  });
});
