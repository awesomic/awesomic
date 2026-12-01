import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { ConnectQueue, ConnectStateStore, ConnectStep } from "@/apps/app-connect-state.ts";
import { issueConnectCookie } from "@/apps/app-connect-state.ts";
import { createAppsConnectionsHandlers } from "../apps-connections.ts";

const USER = randomUUID(),
  TEAM = randomUUID(),
  INSTALLATION = randomUUID(),
  REGISTRATION = randomUUID();
const auth = (userId = USER): AuthContext => ({
  userId,
  email: "person@example.test",
  name: "Person",
  userRole: "member",
  sessionToken: "s",
  teamId: TEAM,
  teamName: "Team",
  teamRole: "member",
});

function harness() {
  const queueId = randomUUID();
  const stateToken = "a".repeat(32);
  const cookie = issueConnectCookie(queueId);
  const queue: ConnectQueue = {
    userId: USER,
    email: "person@example.test",
    toolkits: [INSTALLATION],
    connectionIds: {},
    done: [],
    failed: [],
    returnTo: "/apps",
    connectOrigin: "https://connect.example.test",
    cookieHash: cookie.hash,
    sessionBound: true,
    confirmCodeHash: null,
    confirmed: false,
    pendingStep: {
      kind: "custom_mcp",
      state: stateToken,
      installationId: INSTALLATION,
      pkceVerifier: "initial",
      registrationId: REGISTRATION,
      displayName: "Acme Wiki",
      resource: "https://mcp.example.test/rpc",
      issuer: "https://account.acme.example",
    },
  };
  const queues = new Map<string, ConnectQueue>([[queueId, queue]]);
  const steps = new Map<string, ConnectStep>([
    [stateToken, { kind: "custom_mcp", queueId, userId: USER, installationId: INSTALLATION, pkceVerifier: "initial" }],
  ]);
  const state = {
    loadQueue: async (id: string) => structuredClone(queues.get(id) ?? null),
    saveQueue: async (id: string, q: ConnectQueue) => {
      queues.set(id, structuredClone(q));
      return true;
    },
    deleteQueue: async (id: string) => {
      queues.delete(id);
    },
    createQueue: async () => {},
    createHandoff: async () => "h",
    consumeHandoff: async (token: string | null) => (token === "handoff" ? queueId : null),
    claimAdvance: async () => "claim",
    releaseAdvance: async () => {},
    putStep: async (s: string, step: ConnectStep) => {
      steps.set(s, structuredClone(step));
    },
    consumeStep: async (s: string | null) => (s ? structuredClone(steps.get(s) ?? null) : null),
    stepAlive: async (s: string) => steps.has(s),
  } as ConnectStateStore;
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  const registration = {
    installation_id: INSTALLATION,
    created_by: USER,
    team_id: TEAM,
    display_name: "Acme Wiki",
    scope_type: "user",
    scope_id: USER,
    registration_id: REGISTRATION,
    issuer: "https://account.acme.example",
    authorization_endpoint: "https://account.acme.example/authorize",
    token_endpoint: "https://account.acme.example/token",
    registration_endpoint: "https://account.acme.example/register",
    revocation_endpoint: null,
    resource: "https://mcp.example.test/rpc",
    client_id: "public-client",
    redirect_uri: "https://connect.example.test/api/apps/connections/callback",
  };
  /** Whether the person still belongs to the app's team when the callback reads it. */
  const world = { member: true };
  const query = async (sql: string, params?: unknown[]) => {
    queries.push({ sql, params });
    if (sql.includes("FOR KEY SHARE")) return { rows: [{}], rowCount: 1 };
    if (sql.includes("FROM memberships WHERE user_id = $1 AND team_id = $2 FOR SHARE"))
      return { rows: world.member ? [{}] : [], rowCount: world.member ? 1 : 0 };
    if (sql.includes("AS team_role"))
      return { rows: [{ user_role: "user", team_role: world.member ? "member" : null }], rowCount: 1 };
    if (sql.includes("AS present")) return { rows: [{ present: world.member }], rowCount: 1 };
    if (sql.includes("msv.endpoint_url"))
      return { rows: [{ ...registration, endpoint_url: "https://mcp.example.test/rpc" }], rowCount: 1 };
    if (sql.includes("ms.created_by")) return { rows: [registration], rowCount: 1 };
    if (sql.includes("FROM projects"))
      return {
        rows: [{ team_id: TEAM, visibility: "private", default_access: "view", created_by: randomUUID() }],
        rowCount: 1,
      };
    if (sql.includes("FROM project_collaborators")) return { rows: [{ role: "viewer" }], rowCount: 1 };
    if (sql.includes("SELECT mi.version_id"))
      return { rows: [{ version_id: randomUUID(), binding_id: randomUUID() }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  };
  const pool = { query, connect: async () => ({ query, release: () => {} }) } as any;
  let exchangeCalls = 0,
    probeResource = "";
  const closedCodes: string[] = [];
  const handlers = createAppsConnectionsHandlers({
    pool,
    redis: {
      incr: async () => 1,
      ttl: async () => 60,
      expire: async () => 1,
    } as any,
    client: null,
    store: {
      markQueueFailed: async (_userId: string, _queueId: string, code: string) => {
        closedCodes.push(code);
      },
    } as any,
    state,
    findApp: async () => {
      throw new Error("Composio lookup must not run");
    },
    connectOrigin: null,
    publicAppUrl: "https://app.example.test",
    customMcp: {
      exchange: (async () => {
        exchangeCalls++;
        return { access_token: "access", refresh_token: "refresh", expires_in: 60 };
      }) as any,
      probe: async (resource) => {
        probeResource = resource;
        return { toolNames: ["search_books"] };
      },
      encrypt: (value) => `encrypted:${value}`,
    },
  });
  return {
    handlers,
    queueId,
    stateToken,
    cookie,
    queues,
    steps,
    queries,
    registration,
    world,
    closedCodes,
    exchangeCalls: () => exchangeCalls,
    probeResource: () => probeResource,
  };
}

describe("custom MCP in the app connection chain", () => {
  test("Composio start remains unavailable when its client is null", async () => {
    const h = harness();
    await expect(
      h.handlers.start(
        new Request("https://app.example.test/apps/connections/start", {
          method: "POST",
          body: JSON.stringify({ toolkits: ["gmail"], return_to: "/apps" }),
        }),
        auth(),
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  test("works without Composio, names the app and authorization host, and stamps an S256 authorize step", async () => {
    const h = harness();
    const page = await h.handlers.go(
      new Request("https://connect.example.test/apps/connections/go?handoff=handoff"),
      auth(),
    );
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Acme Wiki");
    expect(html).toContain("account.acme.example");
    expect(html).toContain("You'll sign in to Acme Wiki on account.acme.example's sign-in page.");
    expect(html).not.toContain("connection partner");
    const direct = harness();
    const go = await direct.handlers.go(
      new Request("https://connect.example.test/apps/connections/go?go=1", {
        headers: { Cookie: `apps_connect=${direct.cookie.value}` },
      }),
      auth(),
    );
    expect(go.status).toBe(302);
    const authorize = new URL(go.headers.get("location")!);
    expect(authorize.hostname).toBe("account.acme.example");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("resource")).toBe("https://mcp.example.test/rpc");
    expect(direct.steps.get(direct.stateToken)).toMatchObject({
      registrationId: REGISTRATION,
      clientId: "public-client",
      tokenEndpoint: "https://account.acme.example/token",
    });
  });

  test("browser binding is checked before exchange or probe", async () => {
    const h = harness();
    const response = await h.handlers.callback(
      new Request(`https://connect.example.test/apps/connections/callback?state=${h.stateToken}&code=x`),
      auth(randomUUID()),
    );
    expect(response.headers.get("location")).toContain("reason=mismatch");
    expect(h.exchangeCalls()).toBe(0);
    expect(h.probeResource()).toBe("");
  });

  test("a member removed before callback is refused before exchange", async () => {
    const h = harness();
    Object.assign(h.registration, { scope_type: "team", scope_id: null, created_by: randomUUID() });
    h.world.member = false;
    h.steps.set(h.stateToken, {
      kind: "custom_mcp",
      queueId: h.queueId,
      userId: USER,
      installationId: INSTALLATION,
      pkceVerifier: "v",
      registrationId: REGISTRATION,
      clientId: "c",
      tokenEndpoint: "https://account.acme.example/token",
      resource: "https://mcp.example.test/rpc",
      endpointUrl: "https://mcp.example.test/rpc",
      redirectUri: "https://connect.example.test/api/apps/connections/callback",
      issuer: "https://account.acme.example",
    });
    const response = await h.handlers.callback(
      new Request(`https://connect.example.test/apps/connections/callback?state=${h.stateToken}&code=x`),
      auth(),
    );
    expect(response.headers.get("location")).toContain(`failed=${INSTALLATION}&reason=mismatch`);
    expect(h.closedCodes).toEqual(["authority_lost"]);
    expect(h.exchangeCalls()).toBe(0);
  });

  test("a current project member can complete the callback through the canonical project predicate", async () => {
    const h = harness();
    Object.assign(h.registration, { scope_type: "project", scope_id: randomUUID(), created_by: randomUUID() });
    h.steps.set(h.stateToken, {
      kind: "custom_mcp",
      queueId: h.queueId,
      userId: USER,
      installationId: INSTALLATION,
      pkceVerifier: "v",
      registrationId: REGISTRATION,
      clientId: "c",
      tokenEndpoint: "https://account.acme.example/token",
      resource: "https://mcp.example.test/rpc",
      endpointUrl: "https://mcp.example.test/rpc",
      redirectUri: "https://connect.example.test/api/apps/connections/callback",
      issuer: "https://account.acme.example",
    });
    const response = await h.handlers.callback(
      new Request(`https://connect.example.test/apps/connections/callback?state=${h.stateToken}&code=x`),
      auth(),
    );
    expect(response.headers.get("location")).toContain(`done=${INSTALLATION}`);
    expect(h.exchangeCalls()).toBe(1);
  });

  test("success encrypts the stamped registration token, clears claims, probes stamped resource, stores manifest, and redirects with installation id", async () => {
    const h = harness();
    h.steps.set(h.stateToken, {
      kind: "custom_mcp",
      queueId: h.queueId,
      userId: USER,
      installationId: INSTALLATION,
      pkceVerifier: "verifier",
      registrationId: REGISTRATION,
      clientId: "public-client",
      tokenEndpoint: "https://account.acme.example/token",
      resource: "https://mcp.example.test/rpc",
      endpointUrl: "https://mcp.example.test/rpc",
      redirectUri: "https://connect.example.test/api/apps/connections/callback",
      issuer: "https://account.acme.example",
    });
    const response = await h.handlers.callback(
      new Request(
        `https://connect.example.test/apps/connections/callback?state=${h.stateToken}&code=ok&iss=https%3A%2F%2Faccount.acme.example`,
      ),
      auth(),
    );
    expect(response.headers.get("location")).toContain(`done=${INSTALLATION}`);
    expect(h.probeResource()).toBe("https://mcp.example.test/rpc");
    const upsert = h.queries.find((q) => q.sql.includes("INSERT INTO mcp_user_oauth_tokens"))!;
    expect(upsert.sql).toContain("refresh_claimed_at");
    expect(upsert.params).toContain(REGISTRATION);
    expect(upsert.params).toContain("encrypted:access");
    expect(h.queries.some((q) => q.sql.includes("SET tool_manifest"))).toBe(true);
  });

  test("provider denial fails without a token row; issuer and stale registration refuse before exchange", async () => {
    const denied = harness();
    denied.steps.set(denied.stateToken, {
      kind: "custom_mcp",
      queueId: denied.queueId,
      userId: USER,
      installationId: INSTALLATION,
      pkceVerifier: "v",
      registrationId: REGISTRATION,
      clientId: "c",
      tokenEndpoint: "https://account.acme.example/token",
      resource: "https://mcp.example.test/rpc",
      endpointUrl: "https://mcp.example.test/rpc",
      redirectUri: "https://connect.example.test/api/apps/connections/callback",
      issuer: "https://account.acme.example",
    });
    const response = await denied.handlers.callback(
      new Request(
        `https://connect.example.test/apps/connections/callback?state=${denied.stateToken}&error=access_denied`,
      ),
      auth(),
    );
    expect(response.headers.get("location")).toContain(`failed=${INSTALLATION}`);
    expect(denied.queries.some((q) => q.sql.includes("INSERT INTO mcp_user_oauth_tokens"))).toBe(false);
    for (const variant of ["issuer", "registration"] as const) {
      const h = harness();
      h.steps.set(h.stateToken, {
        kind: "custom_mcp",
        queueId: h.queueId,
        userId: USER,
        installationId: INSTALLATION,
        pkceVerifier: "v",
        registrationId: variant === "registration" ? randomUUID() : REGISTRATION,
        clientId: "c",
        tokenEndpoint: "https://account.acme.example/token",
        resource: "https://mcp.example.test/rpc",
        redirectUri: "https://connect.example.test/api/apps/connections/callback",
        issuer: "https://account.acme.example",
      });
      await h.handlers.callback(
        new Request(
          `https://connect.example.test/apps/connections/callback?state=${h.stateToken}&code=x&iss=${variant === "issuer" ? "https%3A%2F%2Fevil.test" : "https%3A%2F%2Faccount.acme.example"}`,
        ),
        auth(),
      );
      expect(h.exchangeCalls()).toBe(0);
      expect(h.queries.some((q) => q.sql.includes("INSERT INTO mcp_user_oauth_tokens"))).toBe(false);
    }
  });
});
