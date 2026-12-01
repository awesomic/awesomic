import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { initCors } from "@/api/middleware/cors.ts";
import type { RateLimiter } from "@/api/middleware/rate-limit.ts";
import type { ConnectQueue, ConnectStateStore, ConnectStep } from "@/apps/app-connect-state.ts";
import { _resetTeamSecretKeyCacheForTests, decryptTeamSecret } from "@/secrets/team-secrets.ts";
import { createAppsConnectionsHandlers } from "../apps-connections.ts";
import {
  CUSTOM_MCP_UNAVAILABLE_MESSAGE,
  type CustomMcpOAuthInstallation,
  createCustomMcpOAuthRoutes,
  customMcpOAuthAuthority,
} from "../custom-mcp-oauth-routes.ts";

const USER = randomUUID();
const OTHER = randomUUID();
const TEAM = randomUUID();
const INSTALLATION = randomUUID();
const PROJECT = randomUUID();
const REGISTRATION = randomUUID();
const APP_ORIGIN = "https://app.example.test";
const CONNECT_ORIGIN = "https://connect.example.test";
const RESOURCE = "https://mcp.example.test/rpc";
const ISSUER = "https://auth.example.test";

const openLimiter: RateLimiter = { check: async () => null } as RateLimiter;

function ctx(userId = USER): AuthContext {
  return {
    userId,
    email: `${userId}@example.test`,
    name: "Test",
    userRole: "member",
    sessionToken: "test",
    teamId: TEAM,
    teamRole: "member",
    teamName: "Test",
  };
}
/** A browser with no Studio session at all (the system browser of a handed-off chain), as the auth middleware builds it. */
const anonymous = (): AuthContext => ({
  ...ctx(),
  userId: "",
  sessionToken: "",
  userRole: "user",
  teamId: null,
  teamRole: null,
});

function row(overrides: Partial<CustomMcpOAuthInstallation> = {}): CustomMcpOAuthInstallation {
  return {
    installation_id: INSTALLATION,
    created_by: USER,
    team_id: TEAM,
    display_name: "Acme Wiki",
    scope_type: "user",
    scope_id: USER,
    registration_id: REGISTRATION,
    issuer: ISSUER,
    resource: RESOURCE,
    client_id: "client-public",
    redirect_uri: `${CONNECT_ORIGIN}/api/apps/connections/callback`,
    token_endpoint: `${ISSUER}/token`,
    ...overrides,
  };
}

/** The Redis-backed connect store, in memory: single-use handoffs and steps, queues by id. */
function memoryState() {
  const queues = new Map<string, ConnectQueue>();
  const steps = new Map<string, ConnectStep>();
  const handoffs = new Map<string, string>();
  const state = {
    createQueue: async (id: string, value: ConnectQueue) => {
      queues.set(id, structuredClone(value));
    },
    loadQueue: async (id: string) => structuredClone(queues.get(id) ?? null),
    saveQueue: async (id: string, value: ConnectQueue) => {
      if (!queues.has(id)) return false;
      queues.set(id, structuredClone(value));
      return true;
    },
    deleteQueue: async (id: string) => {
      queues.delete(id);
    },
    createHandoff: async (queueId: string) => {
      const token = randomUUID().replaceAll("-", "");
      handoffs.set(token, queueId);
      return token;
    },
    consumeHandoff: async (value: string | null) => {
      const queueId = value ? (handoffs.get(value) ?? null) : null;
      if (value) handoffs.delete(value);
      return queueId;
    },
    putStep: async (token: string, value: ConnectStep) => {
      steps.set(token, structuredClone(value));
    },
    consumeStep: async (token: string | null) => {
      const step = token ? structuredClone(steps.get(token) ?? null) : null;
      if (token) steps.delete(token);
      return step;
    },
    stepAlive: async (token: string) => steps.has(token),
    claimAdvance: async () => "claim",
    releaseAdvance: async () => {},
  } as ConnectStateStore;
  return { state, queues, steps };
}

/**
 * The whole sign-in chain with injected state, database and provider: the
 * start route mints the queue, the public go/callback routes carry the step.
 * `installation`, `registration` and `world` are mutable so a test can edit the
 * app, remove the member or change what the database holds mid-chain.
 */
function chain(overrides: Partial<CustomMcpOAuthInstallation> = {}, endpointUrl = RESOURCE) {
  const memory = memoryState();
  const installation = row(overrides);
  const registration = {
    registration_id: REGISTRATION,
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/authorize`,
    token_endpoint: `${ISSUER}/token`,
    registration_endpoint: `${ISSUER}/register`,
    revocation_endpoint: null,
    resource: installation.resource ?? RESOURCE,
    client_id: "client-public",
    redirect_uri: `${CONNECT_ORIGIN}/api/apps/connections/callback`,
    endpoint_url: endpointUrl,
  };
  const world = {
    member: true,
    viewerScope: "all",
    projectRole: "viewer" as "editor" | "viewer" | null,
    projectVisibility: "private",
    /** The person's role in the app's team, as the database holds it. */
    teamRole: "member",
    disabled: false,
    /** Whether the stamped registration still exists when the manifest is stored. */
    registrationAlive: true,
    /** The installation's current tool list when the manifest is stored. */
    manifest: [] as unknown[],
  };
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  const closed: string[] = [];
  const query = async (sql: string, params?: unknown[]) => {
    queries.push({ sql, params });
    if (sql.includes("FOR KEY SHARE")) return { rows: world.disabled ? [] : [{}], rowCount: world.disabled ? 0 : 1 };
    if (sql.includes("FROM memberships WHERE user_id = $1 AND team_id = $2 FOR SHARE"))
      return { rows: world.member ? [{}] : [], rowCount: world.member ? 1 : 0 };
    if (sql.includes("AS team_role"))
      return {
        rows: world.disabled ? [] : [{ user_role: "user", team_role: world.member ? world.teamRole : null }],
        rowCount: world.disabled ? 0 : 1,
      };
    if (sql.includes("ms.created_by")) return { rows: [structuredClone(installation)], rowCount: 1 };
    if (sql.includes("msv.endpoint_url")) return { rows: [structuredClone(registration)], rowCount: 1 };
    if (sql.includes("FOR SHARE"))
      return { rows: world.registrationAlive ? [{}] : [], rowCount: world.registrationAlive ? 1 : 0 };
    if (sql.includes("msv.tool_manifest"))
      return { rows: [{ version_id: randomUUID(), tool_manifest: world.manifest }], rowCount: 1 };
    if (sql.includes("FROM mcp_bindings WHERE installation_id")) return { rows: [{ id: randomUUID() }], rowCount: 1 };
    if (sql.includes("AS present")) return { rows: [{ present: world.member }], rowCount: 1 };
    if (sql.includes("AS viewer_scope")) return { rows: [{ viewer_scope: world.viewerScope }], rowCount: 1 };
    if (sql.includes("FROM projects"))
      return {
        rows: [{ team_id: TEAM, visibility: world.projectVisibility, default_access: "view", created_by: OTHER }],
        rowCount: 1,
      };
    if (sql.includes("FROM project_collaborators"))
      return world.projectRole ? { rows: [{ role: world.projectRole }], rowCount: 1 } : { rows: [], rowCount: 0 };
    return { rows: [], rowCount: 1 };
  };
  const pool = { query, connect: async () => ({ query, release: () => {} }) } as any;
  const provider = {
    exchanges: 0,
    probes: [] as string[],
    exchangeResult: null as null | (() => never),
    probeResult: null as null | (() => never),
    expiresIn: 60 as number | undefined,
  };
  const routes = createCustomMcpOAuthRoutes({
    pool,
    redis: {} as any,
    state: memory.state,
    publicAppUrl: APP_ORIGIN,
    rateLimiter: openLimiter,
  });
  const handlers = createAppsConnectionsHandlers({
    pool,
    redis: { incr: async () => 1, ttl: async () => 60, expire: async () => 1 } as any,
    client: null,
    store: {
      markQueueFailed: async (_userId: string, _queueId: string, code: string) => {
        closed.push(code);
      },
    } as any,
    state: memory.state,
    findApp: async () => {
      throw new Error("Composio lookup must not run for a custom app");
    },
    connectOrigin: null,
    publicAppUrl: APP_ORIGIN,
    customMcp: {
      exchange: (async () => {
        provider.exchanges++;
        if (provider.exchangeResult) provider.exchangeResult();
        return {
          access_token: "access-token",
          refresh_token: "refresh-token",
          token_type: "Bearer",
          ...(provider.expiresIn === undefined ? {} : { expires_in: provider.expiresIn }),
        };
      }) as any,
      probe: async (endpoint) => {
        provider.probes.push(endpoint);
        if (provider.probeResult) provider.probeResult();
        return { toolNames: ["search_books"] };
      },
    },
  });
  const start = (init: { origin?: string; body?: unknown; who?: AuthContext } = {}) =>
    routes.start(
      new Request(`https://worker/mcp/installations/${INSTALLATION}/oauth/start`, {
        method: "POST",
        headers: {
          ...(init.origin ? { Origin: init.origin } : {}),
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      }),
      init.who ?? ctx(),
    );
  /** start → handoff; returns the queue cookie for the Continue step. */
  async function startAndLand(who = ctx()) {
    const started = (await (await start({ origin: CONNECT_ORIGIN, body: { return_to: "/chat" }, who })).json()) as {
      first_url: string;
    };
    const landed = await handlers.go(new Request(started.first_url), who);
    expect(landed.status).toBe(200);
    return { cookie: landed.headers.get("set-cookie")!.split(";")[0]!, who };
  }
  const pressContinue = (cookie: string, who = ctx()) =>
    handlers.go(new Request(`${CONNECT_ORIGIN}/api/apps/connections/go?go=1`, { headers: { Cookie: cookie } }), who);
  /** start → handoff → Continue → the provider redirect; returns the step token and the queue cookie. */
  async function reachProvider(who = ctx()) {
    const { cookie } = await startAndLand(who);
    const redirect = await pressContinue(cookie, who);
    expect(redirect.status).toBe(302);
    const authorize = new URL(redirect.headers.get("location")!);
    return { authorize, stateToken: authorize.searchParams.get("state")!, cookie };
  }
  const callback = (params: string, who: AuthContext = ctx(), headers: Record<string, string> = {}) =>
    handlers.callback(new Request(`${CONNECT_ORIGIN}/api/apps/connections/callback?${params}`, { headers }), who);
  const tokenInsert = () => queries.find((q) => q.sql.includes("INSERT INTO mcp_user_oauth_tokens"));
  const tokenDelete = () => queries.find((q) => q.sql.includes("DELETE FROM mcp_user_oauth_tokens"));
  const manifestWrite = () => queries.find((q) => q.sql.includes("SET tool_manifest"));
  return {
    ...memory,
    handlers,
    installation,
    registration,
    world,
    queries,
    closed,
    provider,
    start,
    startAndLand,
    pressContinue,
    reachProvider,
    callback,
    tokenInsert,
    tokenDelete,
    manifestWrite,
  };
}

let previousKey: string | undefined;
beforeAll(() => {
  initCors([APP_ORIGIN, CONNECT_ORIGIN]);
  previousKey = process.env.SOMIC_SECRET_ENC_KEY;
  process.env.SOMIC_SECRET_ENC_KEY = "0".repeat(64);
  _resetTeamSecretKeyCacheForTests();
});
afterAll(() => {
  initCors([]);
  if (previousKey === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
  else process.env.SOMIC_SECRET_ENC_KEY = previousKey;
  _resetTeamSecretKeyCacheForTests();
});

describe("custom MCP OAuth start authority", () => {
  test("creator private, team member, and project member are allowed; outsiders are hidden; own-scope members are unavailable", async () => {
    const memberPool = (present: boolean) => ({
      query: async (sql: string) => ({ rows: sql.includes("AS present") ? [{ present }] : [], rowCount: 1 }),
    });
    expect(await customMcpOAuthAuthority(memberPool(true) as any, row(), ctx())).toBe("allowed");
    // A "Just me" app ends with its creator's membership in the app's team.
    expect(await customMcpOAuthAuthority(memberPool(false) as any, row(), ctx())).toBe("not_found");
    const teamPool = (present: boolean, scope = "team") => ({
      query: async (sql: string) => ({
        rows: sql.includes("AS present") ? [{ present }] : [{ viewer_scope: scope }],
        rowCount: 1,
      }),
    });
    expect(
      await customMcpOAuthAuthority(teamPool(true) as any, row({ scope_type: "team", scope_id: null }), ctx(OTHER)),
    ).toBe("allowed");
    expect(
      await customMcpOAuthAuthority(teamPool(false) as any, row({ scope_type: "team", scope_id: null }), ctx(OTHER)),
    ).toBe("not_found");
    expect(
      await customMcpOAuthAuthority(
        teamPool(true, "own") as any,
        row({ scope_type: "team", scope_id: null }),
        ctx(OTHER),
      ),
    ).toBe("unavailable");
    // The creator keeps their own team app even under an own-scope viewer rule.
    expect(
      await customMcpOAuthAuthority(teamPool(true, "own") as any, row({ scope_type: "team", scope_id: null }), ctx()),
    ).toBe("allowed");
    const projectPool = {
      query: async (sql: string) => ({
        rows: sql.includes("AS present")
          ? [{ present: true }]
          : sql.includes("FROM projects")
            ? [{ team_id: TEAM, visibility: "private", default_access: "view", created_by: USER }]
            : sql.includes("project_collaborators")
              ? [{ role: "viewer" }]
              : [],
        rowCount: 1,
      }),
    };
    expect(
      await customMcpOAuthAuthority(projectPool as any, row({ scope_type: "project", scope_id: PROJECT }), ctx(OTHER)),
    ).toBe("allowed");
    expect(await customMcpOAuthAuthority(memberPool(true) as any, row({ scope_type: "user" }), ctx(OTHER))).toBe(
      "not_found",
    );
  });

  test("the creator of a private app gets the chain's start shape", async () => {
    const c = chain();
    const response = await c.start({ origin: APP_ORIGIN, body: { return_to: "/chat" } });
    expect(response.status).toBe(201);
    const body = (await response.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["confirm_code", "first_url", "open_externally"]);
    expect(body.first_url).toStartWith(`${CONNECT_ORIGIN}/api/apps/connections/go?handoff=`);
    expect([...c.queues.values()][0]!.returnTo).toBe("/chat");
  });

  test("a team member on a team app and a project member on a project app may start; an outsider gets 404", async () => {
    const team = chain({ scope_type: "team", scope_id: null, created_by: OTHER });
    expect((await team.start({ who: ctx(USER) })).status).toBe(201);
    const project = chain({ scope_type: "project", scope_id: PROJECT, created_by: OTHER });
    expect((await project.start({ who: ctx(USER) })).status).toBe(201);
    const outsider = chain({ scope_type: "team", scope_id: null, created_by: OTHER });
    outsider.world.member = false;
    await expect(outsider.start({ who: ctx(USER) })).rejects.toMatchObject({ statusCode: 404 });
    await expect(chain().start({ who: ctx(OTHER) })).rejects.toMatchObject({ statusCode: 404 });
  });

  test("an own-scope member is told in words that the app is unavailable, and no queue is minted", async () => {
    const c = chain({ scope_type: "team", scope_id: null, created_by: OTHER });
    c.world.viewerScope = "own";
    const response = await c.start({ who: ctx(USER) });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "unavailable", message: CUSTOM_MCP_UNAVAILABLE_MESSAGE });
    expect(CUSTOM_MCP_UNAVAILABLE_MESSAGE).toBe("Not available for your account");
    expect(c.queues.size).toBe(0);
  });

  test("the start draws on the custom-app probe limiter and refuses once it is spent", async () => {
    const keys: string[] = [];
    const routes = createCustomMcpOAuthRoutes({
      pool: {
        query: async (sql: string) => ({
          rows: sql.includes("AS present") ? [{ present: true }] : [row()],
          rowCount: 1,
        }),
      } as any,
      redis: {} as any,
      state: memoryState().state,
      publicAppUrl: APP_ORIGIN,
      rateLimiter: {
        check: async (key: string) => {
          keys.push(key);
          return Response.json({ error: "rate_limited" }, { status: 429 });
        },
      } as RateLimiter,
    });
    const limited = await routes.start(
      new Request(`https://worker/mcp/installations/${INSTALLATION}/oauth/start`, { method: "POST" }),
      ctx(),
    );
    expect(limited.status).toBe(429);
    expect(keys).toEqual([`mcp-custom-create:${USER}`]);
  });

  test("the minted step is the custom kind bound to the registration version, with nothing provider-stamped yet", async () => {
    const c = chain();
    await c.start({ origin: APP_ORIGIN });
    expect(c.steps.size).toBe(1);
    const [token, step] = [...c.steps.entries()][0]!;
    expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(Object.keys(step).sort()).toEqual([
      "installationId",
      "kind",
      "pkceVerifier",
      "queueId",
      "registrationId",
      "userId",
    ]);
    expect(step).toMatchObject({
      kind: "custom_mcp",
      installationId: INSTALLATION,
      userId: USER,
      registrationId: REGISTRATION,
    });
    expect(typeof (step as { pkceVerifier: string }).pkceVerifier).toBe("string");
    const queue = [...c.queues.values()][0]!;
    expect(queue.pendingStep).toMatchObject({
      kind: "custom_mcp",
      state: token,
      installationId: INSTALLATION,
      registrationId: REGISTRATION,
    });
    expect(queue.pendingStep).not.toHaveProperty("clientId");
    expect(queue.toolkits).toEqual([INSTALLATION]);
    expect(queue.returnTo).toBe("/apps");
  });

  test("the queue runs on the registration's redirect origin even when the request comes from another origin", async () => {
    const c = chain();
    const handed = (await (await c.start({ origin: APP_ORIGIN })).json()) as Record<string, unknown>;
    expect(handed.open_externally).toBe(true);
    expect(handed.confirm_code).toMatch(/^\d{6}$/);
    const queue = [...c.queues.values()][0]!;
    expect(queue.connectOrigin).toBe(CONNECT_ORIGIN);
    expect(queue.sessionBound).toBe(false);
    const same = chain();
    const inPlace = (await (await same.start({ origin: CONNECT_ORIGIN })).json()) as Record<string, unknown>;
    expect(inPlace.open_externally).toBe(false);
    expect(inPlace.confirm_code).toBeNull();
    expect([...same.queues.values()][0]!.sessionBound).toBe(true);
  });

  test("an off-site return_to is refused before any queue exists", async () => {
    const c = chain();
    await expect(c.start({ body: { return_to: "https://evil.example/steal" } })).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(c.queues.size).toBe(0);
  });
});

describe("custom MCP OAuth go", () => {
  test("stamps the step with the current registration and endpoint, and sends the browser to the authorization endpoint", async () => {
    const c = chain(undefined, "https://mcp.example.test/rpc");
    const { authorize, stateToken } = await c.reachProvider();
    const step = c.steps.get(stateToken) as unknown as Record<string, unknown>;
    expect(step).toMatchObject({
      kind: "custom_mcp",
      registrationId: REGISTRATION,
      clientId: "client-public",
      tokenEndpoint: `${ISSUER}/token`,
      resource: RESOURCE,
      endpointUrl: "https://mcp.example.test/rpc",
      issuer: ISSUER,
    });
    expect(authorize.origin + authorize.pathname).toBe(`${ISSUER}/authorize`);
    const params = authorize.searchParams;
    expect(params.get("response_type")).toBe("code");
    expect(params.get("client_id")).toBe("client-public");
    expect(params.get("redirect_uri")).toBe(`${CONNECT_ORIGIN}/api/apps/connections/callback`);
    expect(params.get("state")).toBe(stateToken);
    expect(params.get("code_challenge_method")).toBe("S256");
    expect(params.get("resource")).toBe(RESOURCE);
    const verifier = step.pkceVerifier as string;
    expect(params.get("code_challenge")).toBe(createHash("sha256").update(verifier).digest("base64url"));
    expect((c.queues.get(step.queueId as string)!.pendingStep as { pkceVerifier: string }).pkceVerifier).toBe(verifier);
  });

  test("an app repointed between start and Continue never sends the person to the new server", async () => {
    const c = chain();
    const { cookie } = await c.startAndLand();
    // A team admin edits the endpoint: the registration is replaced under a new version.
    c.registration.registration_id = randomUUID();
    c.installation.registration_id = c.registration.registration_id;
    const response = await c.pressContinue(cookie);
    const location = new URL(response.headers.get("location")!);
    expect(location.pathname).toBe("/apps/connected");
    expect(location.searchParams.get("failed")).toBe(INSTALLATION);
    expect(location.searchParams.get("done")).toBe("");
    expect([...c.steps.values()].some((step) => "clientId" in step)).toBe(false);
    expect(c.queues.size).toBe(0);
  });

  test("Continue or a reload while the consent screen is open reuses the same link, state and verifier", async () => {
    const c = chain();
    const first = await c.reachProvider();
    const verifier = (c.steps.get(first.stateToken) as { pkceVerifier: string }).pkceVerifier;
    const again = await c.pressContinue(first.cookie);
    expect(again.status).toBe(302);
    expect(again.headers.get("location")).toBe(first.authorize.toString());
    expect(c.steps.size).toBe(1);
    expect((c.steps.get(first.stateToken) as { pkceVerifier: string }).pkceVerifier).toBe(verifier);
  });

  test("a link whose step expired is re-issued under a fresh state and verifier", async () => {
    const c = chain();
    const first = await c.reachProvider();
    const firstVerifier = (c.steps.get(first.stateToken) as { pkceVerifier: string }).pkceVerifier;
    // Ten minutes pass: the step record is gone from the store.
    c.steps.delete(first.stateToken);
    const reissued = await c.pressContinue(first.cookie);
    expect(reissued.status).toBe(302);
    const authorize = new URL(reissued.headers.get("location")!);
    const stateToken = authorize.searchParams.get("state")!;
    expect(stateToken).not.toBe(first.stateToken);
    expect(c.steps.has(first.stateToken)).toBe(false);
    const step = c.steps.get(stateToken) as { pkceVerifier: string };
    expect(step.pkceVerifier).not.toBe(firstVerifier);
    expect([...c.queues.values()][0]!.pendingStep).toMatchObject({
      state: stateToken,
      pkceVerifier: step.pkceVerifier,
    });
  });

  test("a repointed app closes the chain on a second Continue too, before any live link is reused", async () => {
    const c = chain();
    const first = await c.reachProvider();
    expect(c.steps.has(first.stateToken)).toBe(true);
    // A team admin edits the endpoint after the first Continue: the link to the old server is still live.
    c.registration.registration_id = randomUUID();
    c.installation.registration_id = c.registration.registration_id;
    c.registration.authorization_endpoint = "https://new-auth.example.test/authorize";
    const second = await c.pressContinue(first.cookie);
    const location = new URL(second.headers.get("location")!);
    expect(location.pathname).toBe("/apps/connected");
    expect(location.searchParams.get("failed")).toBe(INSTALLATION);
    expect(location.hostname).not.toBe("auth.example.test");
    expect(location.hostname).not.toBe("new-auth.example.test");
    expect(c.queues.size).toBe(0);
  });

  test("the Continue page names the custom app and its authorization host without a Composio lookup", async () => {
    const c = chain();
    const started = (await (await c.start({ origin: CONNECT_ORIGIN })).json()) as { first_url: string };
    const html = await (await c.handlers.go(new Request(started.first_url), ctx())).text();
    expect(html).toContain("Acme Wiki");
    expect(html).toContain("auth.example.test");
    // There is no connection partner here: the person signs in at the app's own server.
    expect(html).toContain("You'll sign in to Acme Wiki on auth.example.test's sign-in page.");
    expect(html).not.toContain("connection partner");
  });
});

describe("custom MCP OAuth callback", () => {
  test("a browser with no queue cookie and no same-person session is refused before any provider call, and the chain is closed", async () => {
    const c = chain();
    const { stateToken, cookie } = await c.reachProvider();
    const response = await c.callback(`state=${stateToken}&code=secret-code`, anonymous());
    const location = new URL(response.headers.get("location")!);
    expect(location.searchParams.get("reason")).toBe("mismatch");
    expect(location.searchParams.get("failed")).toBe(INSTALLATION);
    expect(c.provider.exchanges).toBe(0);
    expect(c.provider.probes).toEqual([]);
    expect(c.tokenInsert()).toBeUndefined();
    // Refused means over: the queue is marked failed and gone, Continue finds nothing to resume.
    expect(c.closed).toEqual(["browser_mismatch"]);
    expect(c.queues.size).toBe(0);
    expect((await c.pressContinue(cookie)).status).not.toBe(302);
    // Another person's session is refused the same way.
    const other = chain();
    const second = await other.reachProvider();
    expect((await other.callback(`state=${second.stateToken}&code=x`, ctx(OTHER))).headers.get("location")).toContain(
      "reason=mismatch",
    );
    expect(other.provider.exchanges).toBe(0);
    expect(other.closed).toEqual(["browser_mismatch"]);
  });

  test("a member removed between start and callback is refused, with no exchange, and the chain is closed", async () => {
    const c = chain({ scope_type: "team", scope_id: null, created_by: OTHER });
    const { stateToken } = await c.reachProvider();
    c.world.member = false;
    const response = await c.callback(`state=${stateToken}&code=x`);
    expect(response.headers.get("location")).toContain("reason=mismatch");
    expect(c.provider.exchanges).toBe(0);
    expect(c.tokenInsert()).toBeUndefined();
    expect(c.closed).toEqual(["authority_lost"]);
    expect(c.queues.size).toBe(0);
  });

  test("an iss that is not the registered issuer is refused and closes the chain", async () => {
    const c = chain();
    const { stateToken } = await c.reachProvider();
    const response = await c.callback(`state=${stateToken}&code=x&iss=${encodeURIComponent("https://evil.example")}`);
    expect(response.headers.get("location")).toContain("reason=mismatch");
    expect(c.provider.exchanges).toBe(0);
    expect(c.closed).toEqual(["issuer_mismatch"]);
    expect(c.queues.size).toBe(0);
  });

  test("a registration replaced after go is refused: no exchange, no token row, chain closed", async () => {
    const c = chain();
    const { stateToken } = await c.reachProvider();
    c.installation.registration_id = randomUUID();
    const response = await c.callback(`state=${stateToken}&code=x`);
    expect(response.headers.get("location")).toContain("reason=mismatch");
    expect(c.provider.exchanges).toBe(0);
    expect(c.tokenInsert()).toBeUndefined();
    expect(c.closed).toEqual(["registration_mismatch"]);
    expect(c.queues.size).toBe(0);
  });

  test("a consumed state never comes back: a replayed callback finds nothing", async () => {
    const c = chain();
    const { stateToken } = await c.reachProvider();
    await c.callback(`state=${stateToken}&code=ok`);
    expect(c.steps.has(stateToken)).toBe(false);
    const replay = await c.callback(`state=${stateToken}&code=ok`);
    expect(replay.headers.get("location")).toContain("reason=expired");
    expect(c.provider.exchanges).toBe(1);
  });

  test("a denied or failed provider sign-in is the chain's failed outcome without a row", async () => {
    const denied = chain();
    const first = await denied.reachProvider();
    const response = await denied.callback(`state=${first.stateToken}&error=access_denied`);
    const location = new URL(response.headers.get("location")!);
    expect(location.pathname).toBe("/apps/connected");
    expect(location.searchParams.get("failed")).toBe(INSTALLATION);
    expect(location.searchParams.get("done")).toBe("");
    expect(location.searchParams.get("return_to")).toBe("/chat");
    expect(denied.tokenInsert()).toBeUndefined();
    const refused = chain();
    refused.provider.exchangeResult = () => {
      throw new Error("invalid_grant");
    };
    const second = await refused.reachProvider();
    const failed = await refused.callback(`state=${second.stateToken}&code=bad`);
    expect(new URL(failed.headers.get("location")!).searchParams.get("failed")).toBe(INSTALLATION);
    expect(refused.provider.exchanges).toBe(1);
    expect(refused.tokenInsert()).toBeUndefined();
  });

  test("success stores the encrypted pair under the stamped registration, probes the stamped endpoint, fills the empty tool list and lands on the installation id", async () => {
    // The resource may be only a prefix of the MCP endpoint (RFC 9728); the bearer is tried where it will be sent.
    const c = chain({ resource: "https://mcp.example.test/" }, "https://mcp.example.test/v1/mcp");
    const { stateToken } = await c.reachProvider();
    // The registration row's resource moves after go; the probe must still hit what the step was stamped with.
    c.registration.resource = "https://moved.example.test/";
    c.registration.endpoint_url = "https://moved.example.test/v1/mcp";
    const response = await c.callback(`state=${stateToken}&code=ok&iss=${encodeURIComponent(ISSUER)}`);
    const location = new URL(response.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(`${CONNECT_ORIGIN}/apps/connected`);
    expect(location.searchParams.get("done")).toBe(INSTALLATION);
    expect(location.searchParams.get("return_to")).toBe("/chat");
    expect(c.provider.exchanges).toBe(1);
    expect(c.provider.probes).toEqual(["https://mcp.example.test/v1/mcp"]);
    const insert = c.tokenInsert()!;
    const [installationId, userId, registrationId, accessCiphertext, refreshCiphertext] = insert.params as string[];
    expect([installationId, userId, registrationId]).toEqual([INSTALLATION, USER, REGISTRATION]);
    expect(accessCiphertext).not.toContain("access-token");
    expect(decryptTeamSecret(accessCiphertext!)).toBe("access-token");
    expect(decryptTeamSecret(refreshCiphertext!)).toBe("refresh-token");
    expect(insert.sql).toMatch(/refresh_claimed_at\s*=\s*NULL/);
    expect(c.manifestWrite()).toBeDefined();
    expect(c.tokenDelete()).toBeUndefined();
    expect(c.steps.has(stateToken)).toBe(false);
    expect(c.closed).toEqual([]);
  });

  test("a grant issued with expires_in 0 is stored as already due, never as non-expiring", async () => {
    const c = chain();
    c.provider.expiresIn = 0;
    const before = Date.now();
    const { stateToken } = await c.reachProvider();
    const response = await c.callback(`state=${stateToken}&code=ok`);
    expect(new URL(response.headers.get("location")!).searchParams.get("done")).toBe(INSTALLATION);
    const expiresAt = c.tokenInsert()!.params![5] as Date | null;
    expect(expiresAt).toBeInstanceOf(Date);
    expect(expiresAt!.getTime()).toBeLessThanOrEqual(Date.now());
    expect(expiresAt!.getTime()).toBeGreaterThanOrEqual(before);
    // No lifetime at all is the one case that stores NULL.
    const open = chain();
    open.provider.expiresIn = undefined;
    const second = await open.reachProvider();
    await open.callback(`state=${second.stateToken}&code=ok`);
    expect(open.tokenInsert()!.params![5]).toBeNull();
  });

  test("a later member's sign-in leaves the team-shared tool list alone", async () => {
    const c = chain({ scope_type: "team", scope_id: null, created_by: OTHER });
    c.world.manifest = [{ name: "search_books", label: "Search books" }];
    const { stateToken } = await c.reachProvider();
    const response = await c.callback(`state=${stateToken}&code=ok`);
    expect(new URL(response.headers.get("location")!).searchParams.get("done")).toBe(INSTALLATION);
    expect(c.tokenInsert()).toBeDefined();
    expect(c.manifestWrite()).toBeUndefined();
    expect(c.queries.some((q) => q.sql.includes("DELETE FROM mcp_tool_permissions"))).toBe(false);
  });

  test("a registration that vanished between the token write and the manifest store ends as failed, without the grant", async () => {
    const c = chain();
    const { stateToken } = await c.reachProvider();
    // The edit commits after the exchange; the token upsert still raced ahead of it.
    c.provider.probeResult = () => {
      c.world.registrationAlive = false;
      return undefined as never;
    };
    const response = await c.callback(`state=${stateToken}&code=ok`);
    expect(new URL(response.headers.get("location")!).searchParams.get("failed")).toBe(INSTALLATION);
    expect(c.manifestWrite()).toBeUndefined();
    expect(c.tokenDelete()?.params).toEqual([INSTALLATION, USER, REGISTRATION, c.tokenInsert()?.params?.[3]]);
  });

  test("a grant that cannot list the app's tools is not a sign-in: nothing is written and the chain reports failed", async () => {
    const c = chain();
    const { stateToken } = await c.reachProvider();
    c.provider.probeResult = () => {
      throw new Error("Unauthorized");
    };
    const response = await c.callback(`state=${stateToken}&code=ok`);
    expect(new URL(response.headers.get("location")!).searchParams.get("failed")).toBe(INSTALLATION);
    // Probed before any write, so a person's earlier working sign-in is never replaced by this one.
    expect(c.tokenInsert()).toBeUndefined();
    expect(c.tokenDelete()).toBeUndefined();
    expect(c.manifestWrite()).toBeUndefined();
  });

  test("a sign-in undone after its write deletes only its own grant, never one a second sign-in wrote meanwhile", async () => {
    const c = chain();
    const { stateToken } = await c.reachProvider();
    // The registration goes away between the write and the manifest store.
    c.provider.probeResult = () => {
      c.world.registrationAlive = false;
      return undefined as never;
    };
    await c.callback(`state=${stateToken}&code=ok`);
    const written = c.tokenInsert()?.params?.[3];
    expect(typeof written).toBe("string");
    // The delete names the ciphertext this callback wrote: a newer row holds another one and survives.
    expect(c.tokenDelete()?.sql).toContain("access_ciphertext = $4");
    expect(c.tokenDelete()?.params?.[3]).toBe(written);
  });
});

describe("custom MCP OAuth sign-ins end with the team", () => {
  test("a member removed while the provider answers gets no grant: the final write re-checks under the membership", async () => {
    const c = chain({ scope_type: "team", scope_id: null, created_by: OTHER });
    const { stateToken } = await c.reachProvider();
    // Removal commits while the exchange and the tool listing are in flight.
    c.provider.probeResult = () => {
      c.world.member = false;
      return undefined as never;
    };
    await c.callback(`state=${stateToken}&code=ok`);
    expect(c.provider.exchanges).toBe(1);
    expect(c.tokenInsert()).toBeUndefined();
    expect(c.closed).toEqual(["authority_lost"]);
    // The re-check and the write share one transaction that holds the membership row.
    const lock = c.queries.findIndex((q) => q.sql.includes("FOR KEY SHARE"));
    expect(lock).toBeGreaterThan(c.queries.findIndex((q) => q.sql === "BEGIN"));
  });

  test("the creator of a Just me app who left the team can neither start nor finish its sign-in", async () => {
    const starting = chain({ scope_type: "user", scope_id: USER, created_by: USER });
    starting.world.member = false;
    await expect(starting.start({ origin: CONNECT_ORIGIN, body: { return_to: "/chat" } })).rejects.toThrow();
    const finishing = chain({ scope_type: "user", scope_id: USER, created_by: USER });
    const { stateToken } = await finishing.reachProvider();
    finishing.world.member = false;
    await finishing.callback(`state=${stateToken}&code=ok`);
    expect(finishing.provider.exchanges).toBe(0);
    expect(finishing.tokenInsert()).toBeUndefined();
    expect(finishing.closed).toEqual(["authority_lost"]);
  });
});

describe("custom MCP OAuth callback from a browser with no Studio session", () => {
  /** The chain as the desktop or phone app hands it off: confirmed by code in a browser with no session. */
  async function handedOff(c: ReturnType<typeof chain>) {
    const reached = await c.reachProvider();
    for (const [id, queue] of c.queues) c.queues.set(id, { ...queue, sessionBound: false, confirmed: true });
    return reached;
  }
  test("a team member who sees a team-visible project finishes a project app's sign-in there", async () => {
    const c = chain({ scope_type: "project", scope_id: PROJECT, created_by: OTHER });
    c.world.projectVisibility = "team";
    c.world.projectRole = null;
    const { stateToken, cookie } = await handedOff(c);
    // The hand-off browser carries only the queue cookie, no session: the person's team role comes from the database.
    const response = await c.callback(`state=${stateToken}&code=ok`, anonymous(), { Cookie: cookie });
    expect(c.closed).toEqual([]);
    expect(c.provider.exchanges).toBe(1);
    expect(new URL(response.headers.get("location")!).searchParams.get("done")).toBe(INSTALLATION);
  });

  test("a person removed from the team or disabled meanwhile is refused there", async () => {
    for (const change of ["removed", "disabled"] as const) {
      const c = chain({ scope_type: "project", scope_id: PROJECT, created_by: OTHER });
      c.world.projectVisibility = "team";
      c.world.projectRole = null;
      const { stateToken, cookie } = await handedOff(c);
      if (change === "removed") c.world.member = false;
      else c.world.disabled = true;
      await c.callback(`state=${stateToken}&code=ok`, anonymous(), { Cookie: cookie });
      expect(c.closed).toEqual(["authority_lost"]);
      expect(c.provider.exchanges).toBe(0);
    }
  });
});
