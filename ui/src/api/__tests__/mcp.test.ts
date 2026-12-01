import { afterEach, describe, expect, it, mock } from "bun:test";
import * as v from "valibot";
import { camelToSnake } from "../case";
import {
  buildMcpAvailabilityPath,
  buildMcpOAuthStartPath,
  buildMcpServersPath,
  createMcpServer,
  deleteMcpServer,
  McpAvailabilityResponseSchema,
  McpBindingResponseSchema,
  McpInstallResponseSchema,
  McpSecretResponseSchema,
  McpServerSchema,
  McpTestInstallationResponseSchema,
  startCustomMcpOAuth,
  updateMcpServer,
} from "../mcp";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("buildMcpServersPath", () => {
  it("encodes filters and keeps snake_case query keys at the API boundary", () => {
    const path = buildMcpServersPath({
      q: "social posts",
      category: "Marketing",
      sort: "recently_updated",
      sourceKind: "verified_remote",
      installed: true,
      connected: true,
    });

    expect(path).toContain("q=social+posts");
    expect(path).toContain("source_kind=verified_remote");
    expect(path).toContain("connected=true");
    expect(path).not.toContain("sourceKind=");
  });

  it("omits default all filters", () => {
    expect(buildMcpServersPath({ category: "all", sourceKind: "all" })).toBe("/mcp/servers");
  });
});

describe("buildMcpAvailabilityPath", () => {
  it("uses snake_case scope query keys", () => {
    expect(
      buildMcpAvailabilityPath({
        projectId: "66666666-6666-4666-8666-666666666666",
        taskId: "77777777-7777-4777-8777-777777777777",
      }),
    ).toBe(
      "/mcp/availability?project_id=66666666-6666-4666-8666-666666666666&task_id=77777777-7777-4777-8777-777777777777",
    );
  });
});

describe("buildMcpOAuthStartPath", () => {
  it("keeps the return path at the API boundary using snake_case", () => {
    expect(buildMcpOAuthStartPath("55555555-5555-4555-8555-555555555555", "/apps/slack?project=abc")).toBe(
      "/mcp/installations/55555555-5555-4555-8555-555555555555/oauth/start?return_to=%2Fapps%2Fslack%3Fproject%3Dabc",
    );
  });
});

const server = {
  id: "33333333-3333-4333-8333-333333333333",
  slug: "ordinal",
  displayName: "Ordinal",
  description: "Schedule social posts.",
  category: "Marketing",
  tags: ["social"],
  visibility: "public",
  sourceKind: "verified_remote",
  sourceUrl: "https://app.tryordinal.com/mcp",
  sourceRepo: null,
  ownerTeamId: null,
  createdBy: null,
  status: "active",
  latestVersionId: "44444444-4444-4444-8444-444444444444",
  versionLabel: "remote-preview",
  protocolVersion: "2025-06-18",
  transportKind: "streamable_http",
  endpointUrl: "https://app.tryordinal.com/mcp",
  settingsSchema: {},
  secretSchema: { oauth: { required: true } },
  toolManifest: [
    { name: "create_post", label: "Create post", capabilityClass: "draft", defaultPolicy: "always_allow" },
    { name: "schedule_post", label: "Schedule post", capabilityClass: "schedule", defaultPolicy: "always_ask" },
  ],
  contentDigest: "seed:ordinal",
  registryName: "ordinal",
  registryMetadata: {},
  riskLevel: "high",
  validationStatus: "pending",
  validationReport: {},
  totalInstalls: 0,
  activeInstalls: 0,
  totalCalls: 0,
  successfulCalls: 0,
  failedCalls: 0,
  lastSuccessfulCall: null,
  lastFailedCall: null,
  installationId: null,
  installationStatus: null,
  installationSettings: {},
  healthStatus: "unknown",
  lastCheckedAt: null,
  lastErrorCode: null,
  lastErrorMessage: null,
  installed: false,
  connected: false,
  createdAt: "2026-05-28T10:00:00Z",
  updatedAt: "2026-05-28T10:00:00Z",
};

const installation = {
  id: "55555555-5555-4555-8555-555555555555",
  teamId: "11111111-1111-4111-8111-111111111111",
  serverId: server.id,
  versionId: server.latestVersionId,
  installedBy: null,
  status: "needs_config",
  settings: {},
  healthStatus: "failed",
  lastCheckedAt: "2026-05-28T10:05:00Z",
  lastErrorCode: "validation_not_passed",
  lastErrorMessage: "This tool is visible in the library but is not approved for runtime use yet.",
  createdAt: "2026-05-28T10:00:00Z",
  updatedAt: "2026-05-28T10:05:00Z",
};

describe("custom MCP server API", () => {
  it("uses the create, update, refresh, and delete wire contracts", async () => {
    Object.assign(globalThis, {
      localStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
        clear: () => {},
        key: () => null,
        length: 0,
      } satisfies Storage,
    });
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      const body = init?.method === "POST" ? { server, installation } : { server };
      return new Response(JSON.stringify(camelToSnake(body)), {
        status: init?.method === "POST" ? 201 : 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    await createMcpServer({
      displayName: "Team Notes",
      endpointUrl: "https://notes.example/mcp",
      apiKey: "test-secret",
      authHeaderName: "X-API-Key",
      scopeType: "project",
      scopeId: "66666666-6666-4666-8666-666666666666",
    });
    await updateMcpServer(server.id, { displayName: "Team Notes 2" });
    await updateMcpServer(server.id);
    await deleteMcpServer(server.id);

    expect(calls.map((call) => [call.url, call.init?.method])).toEqual([
      ["/api/mcp/servers", "POST"],
      [`/api/mcp/servers/${server.id}`, "PATCH"],
      [`/api/mcp/servers/${server.id}`, "PATCH"],
      [`/api/mcp/servers/${server.id}`, "DELETE"],
    ]);
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      display_name: "Team Notes",
      endpoint_url: "https://notes.example/mcp",
      api_key: "test-secret",
      auth_header_name: "X-API-Key",
      scope_type: "project",
      scope_id: "66666666-6666-4666-8666-666666666666",
    });
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ display_name: "Team Notes 2" });
    expect(JSON.parse(String(calls[2]?.init?.body))).toEqual({});
  });
});

describe("custom MCP sign-in API", () => {
  it("starts the chain for an installation with a snake_case return_to and reads the chain's start shape back", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(
        JSON.stringify({
          first_url: "https://connect.example/api/apps/connections/go?handoff=h",
          open_externally: true,
          confirm_code: "123456",
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const started = await startCustomMcpOAuth("55555555-5555-4555-8555-555555555555", "/apps");

    expect(calls.map((call) => [call.url, call.init?.method])).toEqual([
      ["/api/mcp/installations/55555555-5555-4555-8555-555555555555/oauth/start", "POST"],
    ]);
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ return_to: "/apps" });
    expect(started).toEqual({
      firstUrl: "https://connect.example/api/apps/connections/go?handoff=h",
      openExternally: true,
      confirmCode: "123456",
    });
  });
});

describe("McpServerSchema", () => {
  it("accepts converted server responses with nested manifest validation", () => {
    expect(v.safeParse(McpServerSchema, server).success).toBe(true);
  });

  it("carries the person's sign-in standing with a custom OAuth app, or null, and rejects an unknown state", () => {
    const userOauth = {
      issuerHost: "account.acme.example",
      resourceHost: "api.acme.example",
      state: "needs_sign_in",
    };
    const parsed = v.safeParse(McpServerSchema, { ...server, userOauth });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.output.userOauth).toEqual(userOauth);
    expect(v.safeParse(McpServerSchema, { ...server, userOauth: null }).success).toBe(true);
    expect(v.safeParse(McpServerSchema, { ...server, userOauth: { ...userOauth, state: "expired" } }).success).toBe(
      false,
    );
  });

  it("accepts hidden tool visibility for admin-only catalog rows", () => {
    expect(v.safeParse(McpServerSchema, { ...server, slug: "figma", visibility: "hidden" }).success).toBe(true);
  });

  it("accepts workspace-local app transports from the catalog API", () => {
    expect(
      v.safeParse(McpServerSchema, { ...server, slug: "video-studio", transportKind: "workspace_local" }).success,
    ).toBe(true);
  });

  it("accepts a custom-app scope echoed on the server row", () => {
    const parsed = v.safeParse(McpServerSchema, { ...server, sourceKind: "team_private", scopeType: "user" });
    expect(parsed.success).toBe(true);
  });

  it("rejects an unknown custom-app scope", () => {
    expect(v.safeParse(McpServerSchema, { ...server, scopeType: "workspace" }).success).toBe(false);
  });

  it("rejects malformed nested tool manifests", () => {
    expect(v.safeParse(McpServerSchema, { ...server, toolManifest: [{ name: "schedule_post" }] }).success).toBe(false);
  });
});

describe("MCP response schemas", () => {
  const binding = {
    id: "77777777-7777-4777-8777-777777777777",
    teamId: "11111111-1111-4111-8111-111111111111",
    installationId: "55555555-5555-4555-8555-555555555555",
    serverId: server.id,
    versionId: server.latestVersionId,
    scopeType: "project",
    scopeId: "66666666-6666-4666-8666-666666666666",
    enabled: true,
    priority: 100,
    activationMode: "available",
    createdAt: "2026-05-28T10:05:00Z",
  };

  it("accepts install responses with the updated server snapshot", () => {
    expect(
      v.safeParse(McpInstallResponseSchema, { installation, server: { ...server, installed: true } }).success,
    ).toBe(true);
  });

  it("accepts health test failures without raw protocol errors", () => {
    expect(
      v.safeParse(McpTestInstallationResponseSchema, {
        installation,
        ok: false,
        errorCode: "validation_not_passed",
        message: "This tool is visible in the library but is not approved for runtime use yet.",
      }).success,
    ).toBe(true);
  });

  it("accepts project binding responses", () => {
    expect(
      v.safeParse(McpBindingResponseSchema, {
        binding,
        server,
      }).success,
    ).toBe(true);
  });

  it("accepts scoped availability responses without requiring server details", () => {
    expect(v.safeParse(McpAvailabilityResponseSchema, { bindings: [binding] }).success).toBe(true);
  });

  it("keeps the app label fields the prompt menu renders, including user scope", () => {
    const parsed = v.safeParse(McpAvailabilityResponseSchema, {
      bindings: [{ ...binding, scopeType: "user", scopeId: null, slug: "linear", displayName: "Linear" }],
    });

    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.output.bindings[0]).toMatchObject({
      scopeType: "user",
      slug: "linear",
      displayName: "Linear",
    });
  });

  it("accepts secret responses after delete when installation is omitted", () => {
    expect(
      v.safeParse(McpSecretResponseSchema, {
        secret: { key: "api_key", configured: false, last4: null },
      }).success,
    ).toBe(true);
  });
});
