import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import { readAwesomicConnection, readAwesomicRefreshToken } from "@/awesomic-cloud/connection-store.ts";
import { forgetAwesomicAccess } from "@/awesomic-cloud/session.ts";
import type { PgPool } from "@/db/pool.ts";
import { _resetTeamSecretKeyCacheForTests } from "@/secrets/team-secrets.ts";
import {
  awesomicCloudStubFetch,
  STUB_INSTANCE_ID,
  STUB_TEAM_ID,
  STUB_USER_TOKEN,
} from "@/shared/__tests__/awesomic-cloud-stub.ts";
import { AWESOMIC_INSTANCE_HEADER } from "@/shared/awesomic-cloud-wire.ts";
import type { AuthContext } from "../../middleware/auth.ts";
import { buildAwesomicRouteEntries, createAwesomicRouteScope } from "../../server-route-awesomic-entries.ts";
import { type AwesomicConnectionDeps, createAwesomicConnectionHandlers } from "../awesomic-connection.ts";

const DB_AVAILABLE = await isDbReachable();
const AWESOMIC = "https://awesomic.example.test";
const OWN = "https://studio.team.example.test";
const METADATA = { scopes_supported: ["instance", "content:read"], code_challenge_methods_supported: ["S256"] };

function memoryStateStore() {
  const entries = new Map<string, string>();
  return {
    entries,
    set: async (key: string, value: string) => entries.set(key, value),
    getdel: async (key: string) => {
      const value = entries.get(key) ?? null;
      entries.delete(key);
      return value;
    },
  };
}

/** Awesomic's OAuth server in front of AC0's stub. The stub registers only its own instance id. */
function fakeAwesomic() {
  const seen: Request[] = [];
  let clients = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    seen.push(request.clone());
    const { pathname } = new URL(request.url);
    if (pathname === "/.well-known/oauth-authorization-server") return Response.json(METADATA);
    if (pathname === "/api/connect/oauth/register")
      return Response.json({ client_id: `dcr_${++clients}` }, { status: 201 });
    if (pathname === "/api/connect/oauth/revoke") return Response.json({});
    if (pathname === "/api/connect/oauth/token")
      return Response.json({
        access_token: STUB_USER_TOKEN,
        refresh_token: "cr_first",
        expires_in: 3600,
        scope: "instance content:read",
      });
    return awesomicCloudStubFetch(request);
  }) as typeof fetch;
  return { seen, fetchImpl };
}

describe("Awesomic connection routes, Awesomic itself", () => {
  test("with no Awesomic URL the Studio reports the feature off", async () => {
    const handlers = createAwesomicConnectionHandlers({
      pool: {} as PgPool,
      stateStore: memoryStateStore(),
      awesomicUrl: null,
      publicAppUrl: OWN,
    });
    const response = await handlers.get(new Request("http://x/"), { userRole: "admin" } as AuthContext);
    expect(await response.json()).toEqual({ enabled: false });
  });
});

describe.skipIf(!DB_AVAILABLE)("Awesomic connection routes", () => {
  let pool: PgPool;
  let admin: AuthContext;
  let teammate: AuthContext;
  const previousKey = process.env.SOMIC_SECRET_ENC_KEY;

  beforeEach(async () => {
    process.env.SOMIC_SECRET_ENC_KEY = "4".repeat(64);
    _resetTeamSecretKeyCacheForTests();
    forgetAwesomicAccess();
    pool = await getTestPool();
    await pool.query("DELETE FROM awesomic_connection");
    // AC0's stub registers exactly one instance id; this Studio is that instance.
    await pool.query("INSERT INTO awesomic_connection (instance_id) VALUES ($1)", [STUB_INSTANCE_ID]);
    const [adminId, teammateId] = [randomUUID(), randomUUID()];
    await pool.query(
      `INSERT INTO users (id, email, name, password_hash, role) VALUES ($1, $2, 'Olena', 'x', 'admin'), ($3, $4, 'Taras', 'x', 'user')`,
      [adminId, `olena-${adminId}@example.test`, teammateId, `taras-${teammateId}@example.test`],
    );
    admin = { userId: adminId, userRole: "admin" } as AuthContext;
    teammate = { userId: teammateId, userRole: "user" } as AuthContext;
  });

  afterAll(async () => {
    await pool?.query("DELETE FROM awesomic_connection");
    process.env.SOMIC_SECRET_ENC_KEY = previousKey;
    _resetTeamSecretKeyCacheForTests();
  });

  function handlersFor(overrides: Partial<AwesomicConnectionDeps> = {}) {
    const awesomic = fakeAwesomic();
    const stateStore = memoryStateStore();
    const handlers = createAwesomicConnectionHandlers({
      pool,
      stateStore,
      awesomicUrl: AWESOMIC,
      publicAppUrl: OWN,
      fetchImpl: awesomic.fetchImpl,
      ...overrides,
    });
    return { handlers, stateStore, seen: awesomic.seen };
  }

  const startBody = (returnTo = "/connect-awesomic") =>
    new Request("http://x/", { method: "POST", body: JSON.stringify({ return_to: returnTo }) });

  async function startConnect(handlers: ReturnType<typeof handlersFor>["handlers"]) {
    const body = (await (await handlers.start(startBody(), admin)).json()) as { authorize_url: string };
    return new URL(body.authorize_url).searchParams.get("state") ?? "";
  }

  const callback = (query: Record<string, string>) =>
    new Request(`${OWN}/api/awesomic/connect/callback?${new URLSearchParams(query)}`);

  test("the first-run step is the admin's only; teammates never see it", async () => {
    const { handlers } = handlersFor();
    expect(await (await handlers.get(new Request("http://x/"), admin)).json()).toMatchObject({
      enabled: true,
      status: "pending",
      step_required: true,
    });
    expect(await (await handlers.get(new Request("http://x/"), teammate)).json()).toMatchObject({
      status: "pending",
      step_required: false,
      can_manage: false,
    });
    await expect(handlers.start(startBody(), teammate)).rejects.toThrow(/admin/i);
  });

  test("an impersonated admin session is neither offered nor allowed to change the connection", async () => {
    const { handlers } = handlersFor();
    const impersonated = { ...admin, impersonatedByUserId: randomUUID() } as AuthContext;
    expect(await (await handlers.get(new Request("http://x/"), impersonated)).json()).toMatchObject({
      status: "pending",
      step_required: false,
      can_manage: false,
    });
    await expect(handlers.start(startBody(), impersonated)).rejects.toThrow(/impersonated session/);
  });

  test("Connect needs an own URL Awesomic can redirect to", async () => {
    const { handlers, seen } = handlersFor({ publicAppUrl: "https://192.168.1.5" });
    expect(await (await handlers.start(startBody(), admin)).json()).toEqual({ ok: false, reason: "own_url" });
    expect(seen).toHaveLength(0);
  });

  test("a full Connect stores the team and an encrypted token, sending the instance header everywhere", async () => {
    const { handlers, seen } = handlersFor();
    const state = await startConnect(handlers);
    const response = await handlers.callback(callback({ state, code: "code-1" }), admin);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/connect-awesomic?awesomic=connected");
    expect(await readAwesomicConnection(pool)).toMatchObject({
      status: "connected",
      teamId: STUB_TEAM_ID,
      oauthClientId: "dcr_1",
    });
    expect((await readAwesomicRefreshToken(pool))?.refreshToken).toBe("cr_first");
    const stored = await pool.query<{ refresh_token_enc: string }>("SELECT refresh_token_enc FROM awesomic_connection");
    expect(stored.rows[0]?.refresh_token_enc).not.toContain("cr_first");
    for (const request of seen) expect(request.headers.get(AWESOMIC_INSTANCE_HEADER)).toBe(STUB_INSTANCE_ID);
    const register = seen.find((request) => new URL(request.url).pathname === "/api/instances/register");
    expect(await register?.json()).toMatchObject({ origin: OWN });
  });

  test("every Connect attempt registers a fresh OAuth client and keeps the one that finished", async () => {
    const { handlers, seen } = handlersFor();
    await startConnect(handlers);
    const second = await startConnect(handlers);
    const registrations = seen.filter((request) => new URL(request.url).pathname === "/api/connect/oauth/register");
    expect(registrations).toHaveLength(2);
    await handlers.callback(callback({ state: second, code: "c" }), admin);
    expect((await readAwesomicConnection(pool)).oauthClientId).toBe("dcr_2");
    const exchange = seen.find((request) => new URL(request.url).pathname === "/api/connect/oauth/token");
    expect(new URLSearchParams(await exchange?.text()).get("client_id")).toBe("dcr_2");
  });

  test.each([
    ["a cancelled consent", { error: "access_denied" }, "not_approved"],
    [
      "an unverified Awesomic account",
      { error: "access_denied", error_description: "verify your email" },
      "not_approved",
    ],
    ["no code", {}, "missing_code"],
  ])("%s returns to the step with Try again and stays pending", async (_name, query, reason) => {
    const { handlers } = handlersFor();
    const state = await startConnect(handlers);
    const response = await handlers.callback(callback({ state, ...query }), admin);
    expect(response.headers.get("Location")).toBe(`/connect-awesomic?awesomic=failed&reason=${reason}`);
    expect((await readAwesomicConnection(pool)).status).toBe("pending");
  });

  test("a callback for someone else's Connect, or a replayed one, fails", async () => {
    const { handlers } = handlersFor();
    const state = await startConnect(handlers);
    expect((await handlers.callback(callback({ state, code: "c" }), teammate)).headers.get("Location")).toContain(
      "reason=state_mismatch",
    );
    expect((await handlers.callback(callback({ state, code: "c" }), admin)).headers.get("Location")).toContain(
      "reason=state_expired",
    );
  });

  test("Continue without Awesomic ends the step; Disconnect revokes and forgets the token", async () => {
    const { handlers, seen } = handlersFor();
    expect(await (await handlers.skip(new Request("http://x/"), admin)).json()).toMatchObject({
      status: "disconnected",
      step_required: false,
    });
    const state = await startConnect(handlers);
    await handlers.callback(callback({ state, code: "c" }), admin);
    const after = await (await handlers.disconnect(new Request("http://x/"), admin)).json();
    expect(after).toMatchObject({ status: "disconnected", team_id: null });
    const revoke = seen.find((request) => new URL(request.url).pathname === "/api/connect/oauth/revoke");
    expect(new URLSearchParams(await revoke?.text()).get("token")).toBe("cr_first");
    expect(await readAwesomicRefreshToken(pool)).toBeNull();
  });
});

describe("Awesomic route mounting", () => {
  const scope = (awesomicUrl: string | null) =>
    createAwesomicRouteScope({ pool: {} as PgPool, redis: {} as Redis }, { awesomicUrl, publicAppUrl: OWN });
  const mounted = (awesomicUrl: string | null) =>
    buildAwesomicRouteEntries(scope(awesomicUrl))
      .filter((entry) => !!entry)
      .map((entry) => `${entry.method} ${entry.path}`);

  test("Awesomic itself mounts only the read route", () => {
    expect(mounted(null)).toEqual(["GET /awesomic/connection"]);
  });

  test("an open-source Studio mounts Connect, its callback and Disconnect", () => {
    expect(mounted(AWESOMIC).sort()).toEqual([
      "DELETE /awesomic/connection",
      "GET /awesomic/connect/callback",
      "GET /awesomic/connect/preflight",
      "GET /awesomic/connection",
      "POST /awesomic/connect/skip",
      "POST /awesomic/connect/start",
    ]);
  });
});
