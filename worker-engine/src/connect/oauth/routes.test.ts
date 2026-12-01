import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type Redis from "ioredis";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { hashConnectToken } from "../tokens.ts";
import { redirectSetKey } from "./contracts.ts";
import { createOAuthRoutes } from "./routes.ts";

const ORIGIN = "https://studio.example";
const RESOURCE = `${ORIGIN}/mcp`;
const originalPublicAppUrl = process.env.PUBLIC_APP_URL;

beforeAll(() => {
  process.env.PUBLIC_APP_URL = ORIGIN;
});
afterAll(() => {
  if (originalPublicAppUrl === undefined) delete process.env.PUBLIC_APP_URL;
  else process.env.PUBLIC_APP_URL = originalPublicAppUrl;
});

class FakeRedis {
  readonly values = new Map<string, { value: string; expiresAt: number | null }>();
  readonly increments: string[] = [];
  readonly getdelCalls: string[] = [];
  now = Date.now();

  async incr(key: string) {
    this.increments.push(key);
    const current = Number(this.read(key) ?? "0") + 1;
    this.values.set(key, { value: String(current), expiresAt: null });
    return current;
  }
  async expire(key: string, seconds: number) {
    const current = this.values.get(key);
    if (!current || current.expiresAt !== null) return 0;
    current.expiresAt = this.now + seconds * 1000;
    return 1;
  }
  async set(key: string, value: string, mode?: string, seconds?: number) {
    this.values.set(key, {
      value,
      expiresAt: mode === "EX" && seconds ? this.now + seconds * 1000 : null,
    });
    return "OK";
  }
  async get(key: string) {
    return this.read(key);
  }
  async getdel(key: string) {
    this.getdelCalls.push(key);
    const value = this.read(key);
    this.values.delete(key);
    return value;
  }
  async del(key: string) {
    return this.values.delete(key) ? 1 : 0;
  }
  advance(milliseconds: number) {
    this.now += milliseconds;
  }
  private read(key: string) {
    const entry = this.values.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= this.now) {
      this.values.delete(key);
      return null;
    }
    return entry.value;
  }
}

function fakePool() {
  const clients = new Map<string, { client_id: string; client_name: string; redirect_uris: string[] }>();
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const pool = {
    async query<T>(sql: string, values: unknown[] = []) {
      queries.push({ sql, values });
      if (sql.includes("INSERT INTO connect_oauth_clients")) {
        const row = {
          client_id: String(values[0]),
          client_name: String(values[1]),
          redirect_uris: JSON.parse(String(values[2])) as string[],
        };
        clients.set(row.client_id, row);
        return { rows: [] as T[], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO connect_grants")) {
        return { rows: [{ id: "22222222-2222-4222-8222-222222222222" } as T], rowCount: 1 };
      }
      if (sql.includes("FROM connect_oauth_clients")) {
        const row = clients.get(String(values[0]));
        return { rows: row ? ([row] as T[]) : [], rowCount: row ? 1 : 0 };
      }
      if (sql.includes("UPDATE connect_grants")) return { rows: [] as T[], rowCount: 1 };
      return { rows: [] as T[], rowCount: 0 };
    },
  } as unknown as PgPool;
  return { pool, clients, queries };
}

const USER: AuthContext = {
  userId: "11111111-1111-4111-8111-111111111111",
  email: "person@example.test",
  name: "Person",
  userRole: "user",
  sessionToken: "session",
  teamId: null,
  teamName: null,
  teamRole: null,
};

function jsonRequest(path: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

describe("connect OAuth routes", () => {
  test("strips bidi controls from a registered client name", async () => {
    const { pool } = fakePool();
    const routes = createOAuthRoutes({ pool, redis: new FakeRedis() as unknown as Redis });
    const response = await routes.register(
      jsonRequest("/connect/oauth/register", {
        client_name: "A\u2066B\u2067C\u200eD\u200fE\u061cF",
        redirect_uris: ["https://client.example/callback"],
      }),
    );
    expect(response.status).toBe(201);
    expect((await response.json()).client_name).toBe("ABCDEF");
  });

  test("registers VS Code and Cursor callbacks as public clients and ignores requested secrets", async () => {
    const { pool } = fakePool();
    const redis = new FakeRedis();
    const routes = createOAuthRoutes({ pool, redis: redis as unknown as Redis });
    const callbackSets = [
      ["http://127.0.0.1:33418", "https://vscode.dev/redirect"],
      [
        "cursor://anysphere.cursor-mcp/oauth/callback",
        "https://www.cursor.com/agents/mcp/oauth/callback",
        "http://localhost:8787/callback",
      ],
    ];
    for (const [index, redirectUris] of callbackSets.entries()) {
      const response = await routes.register(
        jsonRequest("/connect/oauth/register", {
          client_name: "Editor",
          redirect_uris: redirectUris,
          token_endpoint_auth_method: index === 0 ? "client_secret_post" : "client_secret_basic",
          client_secret: "ignored",
        }),
      );
      expect(response.status).toBe(201);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        redirect_uris: redirectUris,
        token_endpoint_auth_method: "none",
      });
      expect(body).not.toHaveProperty("client_secret");
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(response.headers.has("Access-Control-Allow-Credentials")).toBe(false);
    }
  });

  test("serves every discovery response with non-credentialed public CORS", async () => {
    const { pool } = fakePool();
    const routes = createOAuthRoutes({ pool, redis: new FakeRedis() as unknown as Redis });
    for (const response of [
      routes.prm(new Request(`${ORIGIN}/.well-known/oauth-protected-resource`)),
      routes.prmMcp(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`)),
      routes.asMetadata(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`)),
    ]) {
      expect(response.status).toBe(200);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(response.headers.has("Access-Control-Allow-Credentials")).toBe(false);
    }
  });

  test("rejects access tokens in every discovery-route query string", async () => {
    const { pool } = fakePool();
    const routes = createOAuthRoutes({ pool, redis: new FakeRedis() as unknown as Redis });
    for (const response of [
      routes.prm(new Request(`${ORIGIN}/.well-known/oauth-protected-resource?access_token=secret`)),
      routes.prmMcp(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp?access_token=secret`)),
      routes.asMetadata(new Request(`${ORIGIN}/.well-known/oauth-authorization-server?access_token=secret`)),
    ]) {
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_request" });
    }
  });

  test("rejects non-loopback HTTP redirects and applies both registration buckets", async () => {
    const { pool } = fakePool();
    const redis = new FakeRedis();
    const routes = createOAuthRoutes({ pool, redis: redis as unknown as Redis });
    const rejected = await routes.register(
      jsonRequest("/connect/oauth/register", { redirect_uris: ["http://example.com/callback"] }),
    );
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: "invalid_client_metadata" });

    const redirects = ["https://client.example/callback"];
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await routes.register(jsonRequest("/connect/oauth/register", { redirect_uris: redirects }))).status).toBe(
        201,
      );
    }
    expect((await routes.register(jsonRequest("/connect/oauth/register", { redirect_uris: redirects }))).status).toBe(
      429,
    );
    expect(redis.increments).toContain("connect:oauth:rl:register:ip:unknown");
    expect(redis.increments).toContain(`connect:oauth:rl:register:set:${redirectSetKey(redirects)}:unknown`);
  });

  test("allows 30 distinct hosted registrations per IP and rejects the 121st", async () => {
    const { pool } = fakePool();
    const redis = new FakeRedis();
    const routes = createOAuthRoutes({ pool, redis: redis as unknown as Redis });
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const response = await routes.register(
        jsonRequest("/connect/oauth/register", { redirect_uris: [`https://client-${attempt}.example/callback`] }),
      );
      expect(response.status).toBe(201);
    }
    redis.values.set("connect:oauth:rl:register:ip:unknown", { value: "120", expiresAt: null });
    expect(
      (
        await routes.register(
          jsonRequest("/connect/oauth/register", { redirect_uris: ["https://overflow.example/callback"] }),
        )
      ).status,
    ).toBe(429);
  });

  test("authorize validation errors stay on Studio and PKCE S256 is mandatory", async () => {
    const { pool, clients } = fakePool();
    const redis = new FakeRedis();
    clients.set("dcr_client", {
      client_id: "dcr_client",
      client_name: "Editor",
      redirect_uris: ["https://client.example/callback"],
    });
    const routes = createOAuthRoutes({ pool, redis: redis as unknown as Redis });
    for (const query of [
      "response_type=code&client_id=missing&redirect_uri=https%3A%2F%2Fevil.example%2Fcallback",
      "response_type=code&client_id=dcr_client&redirect_uri=https%3A%2F%2Fclient.example%2Fcallback",
      "response_type=code&client_id=dcr_client&redirect_uri=https%3A%2F%2Fclient.example%2Fcallback&code_challenge=abc&code_challenge_method=plain",
    ]) {
      const response = await routes.authorizeContext(
        new Request(`${ORIGIN}/connect/oauth/authorize-context?${query}`),
        USER,
      );
      expect(response.status).toBe(400);
      expect(response.headers.has("Location")).toBe(false);
    }
  });

  test("defaults a missing resource, rejects another target, and adds iss to both consent outcomes", async () => {
    const { pool, clients, queries } = fakePool();
    const redis = new FakeRedis();
    clients.set("dcr_client", {
      client_id: "dcr_client",
      client_name: "Editor",
      redirect_uris: ["https://client.example/callback"],
    });
    const routes = createOAuthRoutes({ pool, redis: redis as unknown as Redis });
    const query =
      "response_type=code&client_id=dcr_client&redirect_uri=https%3A%2F%2Fclient.example%2Fcallback&scope=read%20chat&state=state-1&code_challenge=" +
      "A".repeat(43) +
      "&code_challenge_method=S256";
    const context = await routes.authorizeContext(
      new Request(`${ORIGIN}/connect/oauth/authorize-context?${query}`),
      USER,
    );
    expect(context.status).toBe(200);
    const contextBody = (await context.json()) as { nonce: string; resource: string };
    expect(contextBody.resource).toBe(RESOURCE);

    const denied = await routes.consent(
      jsonRequest("/connect/oauth/consent", { nonce: contextBody.nonce, approved: false }, { Origin: ORIGIN }),
      USER,
    );
    expect(denied.status).toBe(200);
    expect(new URL(((await denied.json()) as { redirect_to: string }).redirect_to).searchParams.get("iss")).toBe(
      ORIGIN,
    );

    const otherTarget = await routes.authorizeContext(
      new Request(`${ORIGIN}/connect/oauth/authorize-context?${query}&resource=https%3A%2F%2Fevil.example%2Fmcp`),
      USER,
    );
    expect(otherTarget.status).toBe(400);
    expect(await otherTarget.json()).toMatchObject({ error: "invalid_target" });

    const approvedContext = await routes.authorizeContext(
      new Request(`${ORIGIN}/connect/oauth/authorize-context?${query}&state=state-2`),
      USER,
    );
    const approvedNonce = ((await approvedContext.json()) as { nonce: string }).nonce;
    const approved = await routes.consent(
      jsonRequest(
        "/connect/oauth/consent",
        { nonce: approvedNonce, scopes: ["read"], approved: true },
        { Origin: ORIGIN },
      ),
      USER,
    );
    expect(approved.status).toBe(200);
    const approvedLocation = new URL(((await approved.json()) as { redirect_to: string }).redirect_to);
    expect(approvedLocation.searchParams.get("iss")).toBe(ORIGIN);
    expect(approvedLocation.searchParams.get("code")).toStartWith("awac_");
    expect(queries.find(({ sql }) => sql.includes("INSERT INTO connect_grants"))?.values[2]).toEqual(["read"]);

    const replay = await routes.consent(
      jsonRequest("/connect/oauth/consent", { nonce: approvedNonce, approved: true }, { Origin: ORIGIN }),
      USER,
    );
    expect(replay.status).toBe(403);

    const wrongOriginContext = await routes.authorizeContext(
      new Request(`${ORIGIN}/connect/oauth/authorize-context?${query}&state=state-3`),
      USER,
    );
    const wrongOriginNonce = ((await wrongOriginContext.json()) as { nonce: string }).nonce;
    const wrongOrigin = await routes.consent(
      jsonRequest(
        "/connect/oauth/consent",
        { nonce: wrongOriginNonce, approved: true },
        { Origin: "https://evil.example" },
      ),
      USER,
    );
    expect(wrongOrigin.status).toBe(403);
  });

  test("refuses impersonated consent before consuming the one-time nonce", async () => {
    const { pool } = fakePool();
    const redis = new FakeRedis();
    const routes = createOAuthRoutes({ pool, redis: redis as unknown as Redis });
    await expect(
      routes.consent(jsonRequest("/connect/oauth/consent", { nonce: "nonce" }, { Origin: ORIGIN }), {
        ...USER,
        impersonatedByUserId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      }),
    ).rejects.toEqual(
      expect.objectContaining({
        message: "These actions are unavailable while impersonating a user",
        statusCode: 403,
      }),
    );
    expect(redis.getdelCalls).toEqual([]);
  });

  test("keys token limits by credential hash and keeps public responses non-credentialed", async () => {
    const { pool } = fakePool();
    const redis = new FakeRedis();
    const routes = createOAuthRoutes({ pool, redis: redis as unknown as Redis });
    for (const code of ["first-code", "second-code"]) {
      const response = await routes.token(
        new Request(`${ORIGIN}/connect/oauth/token`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ grant_type: "authorization_code", code }),
        }),
      );
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(response.headers.has("Access-Control-Allow-Credentials")).toBe(false);
    }
    expect(redis.increments).toContain(`connect:oauth:rl:token:credential:${hashConnectToken("first-code")}:unknown`);
    expect(redis.increments).toContain(`connect:oauth:rl:token:credential:${hashConnectToken("second-code")}:unknown`);
    const preflight = routes.options();
    expect(preflight.status).toBe(204);
    expect(preflight.headers.has("Access-Control-Allow-Credentials")).toBe(false);
  });
});

describe("missing PUBLIC_APP_URL", () => {
  test("builds the routes and answers discovery with 503 instead of crashing the server", async () => {
    delete process.env.PUBLIC_APP_URL;
    try {
      const routes = createOAuthRoutes({ pool: {} as PgPool, redis: new FakeRedis() as unknown as Redis });
      const response = await routes.asMetadata(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`));
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: "temporarily_unavailable" });
    } finally {
      process.env.PUBLIC_APP_URL = ORIGIN;
    }
  });
});
