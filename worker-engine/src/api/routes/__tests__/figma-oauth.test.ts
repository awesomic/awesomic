import { afterEach, describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { _resetKeyCacheForTests, decryptSecret } from "@/lib/secret-crypto.ts";
import { createFigmaOAuthRoutes } from "../figma-oauth.ts";

const STARTER_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_USER_ID = "33333333-3333-4333-8333-333333333333";
const STATE = "figma-state-123";
const CALLBACK_URL = `https://studio.example/api/integrations/figma/oauth/callback?code=code-1&state=${STATE}`;
const ENV_KEYS = [
  "FIGMA_OAUTH_CLIENT_ID",
  "FIGMA_OAUTH_CLIENT_SECRET",
  "FIGMA_OAUTH_REDIRECT_URI",
  "FIGMA_PAT_ENC_KEY",
  "UI_BASE_URL",
] as const;
const ORIGINAL_ENV = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

function ctxFor(userId: string): AuthContext {
  return {
    userId,
    email: "designer@test.local",
    name: "Designer",
    userRole: "user",
    sessionToken: "token",
    teamId: null,
    teamName: null,
    teamRole: null,
  } as AuthContext;
}

function setup() {
  process.env.FIGMA_OAUTH_CLIENT_ID = "figma-client";
  process.env.FIGMA_OAUTH_CLIENT_SECRET = "figma-secret";
  process.env.FIGMA_OAUTH_REDIRECT_URI = "https://studio.example/api/integrations/figma/oauth/callback";
  process.env.FIGMA_PAT_ENC_KEY = "2".repeat(64);
  process.env.UI_BASE_URL = "https://ui.test";
  _resetKeyCacheForTests();

  const stateRecord = { user_id: STARTER_ID, verifier: "verifier-1", ui_return_path: "/team-settings" };
  const redis = {
    getdel: async (key: string) => (key.endsWith(STATE) ? JSON.stringify(stateRecord) : null),
  };
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      return { rows: [{ user_id: params[0] }], rowCount: 1 };
    },
  };
  const fetched: string[] = [];
  globalThis.fetch = (async (url: string | URL) => {
    const target = url.toString();
    fetched.push(target);
    if (target.includes("/v1/oauth/token")) {
      return Response.json({ access_token: "figma-access", refresh_token: "figma-refresh", expires_in: 3600 });
    }
    if (target.includes("/v1/me")) return Response.json({ id: "figma-user-1", handle: "designer" });
    throw new Error(`unexpected fetch to ${target}`);
  }) as typeof fetch;

  const routes = createFigmaOAuthRoutes({ pool: pool as never, redis: redis as never });
  return { routes, queries, fetched };
}

describe("Figma OAuth callback", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const [key, value] of ORIGINAL_ENV) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    _resetKeyCacheForTests();
  });

  test("a Figma connect link started by another user never stores the completing user's token", async () => {
    const { routes, queries, fetched } = setup();

    const res = await routes.oauthCallback(new Request(CALLBACK_URL), ctxFor(OTHER_USER_ID));

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://ui.test/team-settings?figma=failed&reason=state_mismatch");
    expect(fetched).toEqual([]);
    expect(queries).toEqual([]);
  });

  test("the user who started the Figma connection gets their token stored", async () => {
    const { routes, queries } = setup();

    const res = await routes.oauthCallback(new Request(CALLBACK_URL), ctxFor(STARTER_ID));

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://ui.test/team-settings?figma=connected");
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toContain("INSERT INTO figma_oauth_tokens");
    expect(queries[0]?.params[0]).toBe(STARTER_ID);
    expect(decryptSecret(String(queries[0]?.params[1]))).toBe("figma-access");
  });
});
