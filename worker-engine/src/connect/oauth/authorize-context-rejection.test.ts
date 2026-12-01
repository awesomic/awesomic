import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type Redis from "ioredis";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { overrideLogLevelForTest } from "@/shared/logger.ts";
import { createOAuthRoutes } from "./routes.ts";

const ORIGIN = "https://studio.example";
const originalPublicAppUrl = process.env.PUBLIC_APP_URL;
// CI runs tests with LOG_LEVEL=error; these cases read the warn-level rejection lines.
let restoreLogLevel: (() => void) | null = null;
beforeAll(() => {
  process.env.PUBLIC_APP_URL = ORIGIN;
  restoreLogLevel = overrideLogLevelForTest("warn");
});
afterAll(() => {
  restoreLogLevel?.();
  if (originalPublicAppUrl === undefined) delete process.env.PUBLIC_APP_URL;
  else process.env.PUBLIC_APP_URL = originalPublicAppUrl;
});

// Distinctive sentinels: none of them may appear anywhere in a written log line.
const SENTINEL = {
  clientId: "dcr_sentinel-client-7f3a",
  unknownClientId: "dcr_sentinel-unknown-9c1d",
  redirect: "https://sentinel-redirect.example/cb-5e8b",
  otherRedirect: "https://sentinel-other-redirect.example/cb-2a6f",
  state: "sentinel-state-4d2c",
  challenge: "SENTINELchallenge_0123456789abcdefABCDEFxyz",
  badChallenge: "sentinel-bad-challenge-8b1e",
  scope: "sentinel-scope-6c3f",
  resource: "https://sentinel-resource.example/mcp-1b9d",
  clientName: "Sentinel Client Name 3e7a",
  cookie: "sentinel-cookie-5f2b",
  authorization: "Bearer sentinel-token-0d4e",
  email: "sentinel-person@example.test",
  sessionToken: "sentinel-session-7a1c",
} as const;

const USER: AuthContext = {
  userId: "11111111-1111-4111-8111-111111111111",
  email: SENTINEL.email,
  name: "Person",
  userRole: "user",
  sessionToken: SENTINEL.sessionToken,
  teamId: null,
  teamName: null,
  teamRole: null,
};

function fakes(options: { failLookup?: boolean } = {}) {
  const pool = {
    async query<T>(_sql: string, values: unknown[] = []) {
      if (options.failLookup) throw new Error(`lookup failed for ${String(values[0])}`);
      const row =
        values[0] === SENTINEL.clientId
          ? { client_id: SENTINEL.clientId, client_name: SENTINEL.clientName, redirect_uris: [SENTINEL.redirect] }
          : null;
      return { rows: row ? ([row] as T[]) : [], rowCount: row ? 1 : 0 };
    },
  } as unknown as PgPool;
  const redis = { set: async () => "OK" } as unknown as Redis;
  return createOAuthRoutes({ pool, redis });
}

const VALID: Record<string, string> = {
  response_type: "code",
  client_id: SENTINEL.clientId,
  redirect_uri: SENTINEL.redirect,
  scope: "read chat",
  state: SENTINEL.state,
  code_challenge: SENTINEL.challenge,
  code_challenge_method: "S256",
  resource: `${ORIGIN}/mcp`,
};

function request(overrides: Record<string, string | null>, requestId?: string) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries({ ...VALID, ...overrides })) if (value !== null) params.set(key, value);
  const headers: Record<string, string> = { Cookie: SENTINEL.cookie, Authorization: SENTINEL.authorization };
  if (requestId) headers["x-request-id"] = requestId;
  return new Request(`${ORIGIN}/connect/oauth/authorize-context?${params}`, { headers });
}

let stderr: ReturnType<typeof spyOn<typeof process.stderr, "write">> | null = null;
let stdout: ReturnType<typeof spyOn<typeof process.stdout, "write">> | null = null;
function captureLogs() {
  stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
  stdout = spyOn(process.stdout, "write").mockImplementation(() => true);
}
afterEach(() => {
  stderr?.mockRestore();
  stdout?.mockRestore();
  stderr = stdout = null;
});
function written(): string[] {
  return [...(stderr?.mock.calls ?? []), ...(stdout?.mock.calls ?? [])].map((call) => String(call[0]));
}
function rejectionEvents(): Array<Record<string, unknown>> {
  return written()
    .flatMap((line) => line.split("\n"))
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.event === "connect_oauth_authorize_context_rejected");
}

const CASES: Array<{
  reason: string;
  overrides: Record<string, string | null>;
  status: number;
  body: { error: string; error_description: string };
}> = [
  {
    reason: "client_not_found",
    overrides: { client_id: SENTINEL.unknownClientId },
    status: 400,
    body: { error: "invalid_request", error_description: "invalid client or redirect_uri" },
  },
  {
    reason: "redirect_mismatch",
    overrides: { redirect_uri: SENTINEL.otherRedirect },
    status: 400,
    body: { error: "invalid_request", error_description: "invalid client or redirect_uri" },
  },
  {
    reason: "unsupported_response_type",
    overrides: { response_type: "token" },
    status: 400,
    body: { error: "invalid_request", error_description: "invalid client or redirect_uri" },
  },
  {
    reason: "pkce_method_unsupported",
    overrides: { code_challenge_method: "plain" },
    status: 400,
    body: { error: "invalid_request", error_description: "PKCE S256 is required" },
  },
  {
    reason: "pkce_challenge_invalid",
    overrides: { code_challenge: SENTINEL.badChallenge },
    status: 400,
    body: { error: "invalid_request", error_description: "PKCE S256 is required" },
  },
  {
    reason: "invalid_scope",
    overrides: { scope: `read ${SENTINEL.scope}` },
    status: 400,
    body: { error: "invalid_scope", error_description: "read scope is required" },
  },
  {
    reason: "invalid_resource",
    overrides: { resource: SENTINEL.resource },
    status: 400,
    body: { error: "invalid_target", error_description: "resource must be the Studio MCP resource" },
  },
];

describe("authorize-context rejection log", () => {
  for (const testCase of CASES) {
    test(`${testCase.reason}: keeps the response and logs one sanitized event`, async () => {
      captureLogs();
      const response = await fakes().authorizeContext(request(testCase.overrides, "req-4568"), USER);

      expect(response.status).toBe(testCase.status);
      expect(response.headers.has("Location")).toBe(false);
      expect(await response.json()).toEqual(testCase.body);

      const events = rejectionEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        level: "warn",
        component: "connect-oauth",
        msg: "OAuth authorize-context request rejected",
        event: "connect_oauth_authorize_context_rejected",
        route: "GET /connect/oauth/authorize-context",
        reason: testCase.reason,
        status: testCase.status,
        request_id: "req-4568",
        user_id: USER.userId,
      });
      expect(typeof events[0]?.ts).toBe("string");

      const serialized = written().join("");
      for (const value of Object.values(SENTINEL)) expect(serialized).not.toContain(value);
      expect(serialized).not.toContain("authorize-context?");
    });
  }

  test("unknown client and redirect mismatch share one public response but log distinct reasons", async () => {
    captureLogs();
    const routes = fakes();
    const unknown = await routes.authorizeContext(request({ client_id: SENTINEL.unknownClientId }), USER);
    const mismatch = await routes.authorizeContext(request({ redirect_uri: SENTINEL.otherRedirect }), USER);
    expect(await unknown.text()).toBe(await mismatch.text());
    expect(rejectionEvents().map((event) => event.reason)).toEqual(["client_not_found", "redirect_mismatch"]);
  });

  test("an unexpected failure keeps the 500 response and logs server_error without the error text", async () => {
    captureLogs();
    const response = await fakes({ failLookup: true }).authorizeContext(request({}), USER);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "server_error", error_description: "OAuth request failed" });
    const events = rejectionEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ level: "error", reason: "server_error", status: 500 });
    const serialized = written().join("");
    for (const value of Object.values(SENTINEL)) expect(serialized).not.toContain(value);
  });

  test("an unsafe caller request id is dropped instead of logged", async () => {
    captureLogs();
    await fakes().authorizeContext(request({ response_type: "token" }, `${SENTINEL.state} with spaces "quoted"`), USER);
    await fakes().authorizeContext(request({ response_type: "token" }), USER);
    expect(rejectionEvents().map((event) => event.request_id)).toEqual([null, null]);
    expect(written().join("")).not.toContain(SENTINEL.state);
  });

  test("a valid request still returns the consent context and logs no rejection", async () => {
    captureLogs();
    const response = await fakes().authorizeContext(request({}), USER);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      client_id: SENTINEL.clientId,
      client_name: SENTINEL.clientName,
      redirect_uri: SENTINEL.redirect,
      state: SENTINEL.state,
      scopes: ["read", "chat"],
      resource: `${ORIGIN}/mcp`,
    });
    expect(rejectionEvents()).toHaveLength(0);
  });
});
