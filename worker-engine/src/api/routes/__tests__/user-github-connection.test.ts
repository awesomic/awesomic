import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import {
  encryptUserGithubToken,
  type GithubOAuthConfig,
  loadGithubOAuthConfig,
} from "@/integrations/user-github-connection.ts";
import type { AuthContext } from "../../middleware/auth.ts";
import { createUserGithubConnectionHandlers } from "../user-github-connection.ts";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_USER_ID = "22222222-2222-4222-8222-222222222222";
const ctx = { userId: USER_ID } as AuthContext;
const DB_REACHABLE = await isDbReachable();

const CONFIG: GithubOAuthConfig = {
  clientId: "Iv23liClientId",
  clientSecret: "client-secret-value",
  redirectUri: "https://studio.example/api/me/github-connection/oauth/callback",
  installUrl: "https://github.com/apps/awesomic-studio/installations/new",
};

beforeEach(() => {
  process.env.SOMIC_SECRET_ENC_KEY = "0".repeat(64);
});

afterEach(() => {
  delete process.env.SOMIC_SECRET_ENC_KEY;
});

function recordingPool(token?: string) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  return {
    calls,
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.startsWith("INSERT INTO user_github_connections")) {
        return {
          rows: [
            {
              encrypted_token: params[1],
              token_last4: params[2],
              github_login: params[4],
              commit_name: params[5],
              commit_email: params[6],
              created_at: "2026-09-28T10:00:00Z",
              updated_at: "2026-09-28T10:00:00Z",
            },
          ],
        };
      }
      if (sql.startsWith("SELECT encrypted_token FROM user_github_connections")) {
        return {
          rows: token ? [{ encrypted_token: encryptUserGithubToken(USER_ID, token) }] : [],
          rowCount: token ? 1 : 0,
        };
      }
      if (sql.startsWith("DELETE")) return { rows: [], rowCount: 1 };
      return { rows: [] };
    },
  };
}

function memoryStateStore() {
  const entries = new Map<string, { value: string; ttl: number }>();
  return {
    entries,
    set: async (key: string, value: string, _mode: "EX", ttl: number) => {
      entries.set(key, { value, ttl });
      return "OK";
    },
    getdel: async (key: string) => {
      const entry = entries.get(key);
      entries.delete(key);
      return entry?.value ?? null;
    },
  };
}

/** GitHub as the callback meets it: the token endpoint, `GET /user`, then the person's App installations. */
function github(
  tokenBody: unknown,
  tokenStatus = 200,
  revokeStatus = 204,
  installations: number | "error" | "malformed" = 1,
) {
  const requests: Array<{ url: string; method: string; headers: Headers; body: string | null }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({
      url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: init?.body ? String(init.body) : null,
    });
    if (url === "https://github.com/login/oauth/access_token") return Response.json(tokenBody, { status: tokenStatus });
    if (url === "https://api.github.com/user")
      return Response.json({ id: 583231, login: "octocat", name: "The Octocat" });
    if (url === "https://api.github.com/user/installations?per_page=1") {
      if (installations === "error") return new Response("unavailable", { status: 503 });
      if (installations === "malformed") return Response.json({ total_count: -1 });
      return Response.json({ total_count: installations, installations: [] });
    }
    if (url === `https://api.github.com/applications/${CONFIG.clientId}/grant`) {
      return new Response(null, { status: revokeStatus });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof fetch;
  return { requests, fetchImpl };
}

function handlersWith(
  overrides: {
    fetchImpl?: typeof fetch;
    config?: GithubOAuthConfig | null;
    token?: string;
    warn?: (message: string, extra?: Record<string, unknown>) => void;
  } = {},
) {
  const pool = recordingPool(overrides.token);
  const stateStore = memoryStateStore();
  const handlers = createUserGithubConnectionHandlers({
    pool: pool as never,
    stateStore,
    fetchImpl: overrides.fetchImpl,
    loadConfig: () => (overrides.config === undefined ? CONFIG : overrides.config),
    log: { warn: overrides.warn ?? (() => {}) },
  });
  return { pool, stateStore, handlers };
}

type Handlers = ReturnType<typeof handlersWith>["handlers"];

async function startFlow(handlers: Handlers, returnTo = "/apps?tool=github") {
  const response = await handlers.oauthStart(
    new Request(`https://studio.example/me/github-connection/oauth/start?return_to=${encodeURIComponent(returnTo)}`),
    ctx,
  );
  const location = new URL(response.headers.get("location") ?? "");
  return { response, location, state: location.searchParams.get("state") ?? "" };
}

function callback(query: Record<string, string>) {
  return new Request(`https://studio.example/me/github-connection/oauth/callback?${new URLSearchParams(query)}`);
}

describe("connecting your own GitHub through the GitHub App", () => {
  test("Connect sends the browser to GitHub with PKCE and remembers who started it", async () => {
    const { handlers, stateStore } = handlersWith();
    const { response, location, state } = await startFlow(handlers);
    expect(response.status).toBe(302);
    expect(`${location.origin}${location.pathname}`).toBe("https://github.com/login/oauth/authorize");
    expect(location.searchParams.get("client_id")).toBe(CONFIG.clientId);
    expect(location.searchParams.get("redirect_uri")).toBe(CONFIG.redirectUri);
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.has("scope")).toBe(false);
    expect(state.length).toBeGreaterThan(20);

    const stored = stateStore.entries.get(`github-user:oauth:state:${state}`);
    expect(stored?.ttl).toBe(600);
    const record = JSON.parse(stored?.value ?? "{}");
    expect(record).toMatchObject({ userId: USER_ID, returnTo: "/apps?tool=github" });
    const challenge = createHash("sha256").update(record.verifier).digest("base64url");
    expect(location.searchParams.get("code_challenge")).toBe(challenge);
  });

  test("approving on GitHub stores the person's token and lands them back where they started", async () => {
    const { requests, fetchImpl } = github({ access_token: "ghu_usertoken9876", token_type: "bearer", scope: "" });
    const { handlers, pool } = handlersWith({ fetchImpl });
    const { state } = await startFlow(handlers);

    const response = await handlers.oauthCallback(callback({ code: "one-time-code", state }), ctx);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/apps?tool=github&github=connected");

    const exchange = new URLSearchParams(requests[0]?.body ?? "");
    expect(exchange.get("code")).toBe("one-time-code");
    expect(exchange.get("client_secret")).toBe(CONFIG.clientSecret);
    expect(exchange.get("code_verifier")?.length).toBe(43);

    const insert = pool.calls.find((call) => call.sql.startsWith("INSERT"));
    expect(insert?.params[0]).toBe(USER_ID);
    expect(String(insert?.params[1])).not.toContain("ghu_usertoken9876");
    expect(insert?.params[4]).toBe("octocat");
    expect(insert?.params[6]).toBe("583231+octocat@users.noreply.github.com");
  });

  test("someone with the App installed nowhere goes straight on to pick repositories", async () => {
    const { requests, fetchImpl } = github({ access_token: "ghu_usertoken9876" }, 200, 204, 0);
    const { handlers, pool } = handlersWith({ fetchImpl });
    const { state } = await startFlow(handlers);

    const response = await handlers.oauthCallback(callback({ code: "one-time-code", state }), ctx);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(CONFIG.installUrl);
    expect(pool.calls.some((call) => call.sql.startsWith("INSERT"))).toBe(true);
    const check = requests.find((request) => request.url.startsWith("https://api.github.com/user/installations"));
    expect(check?.headers.get("authorization")).toBe("Bearer ghu_usertoken9876");
  });

  test("an installation check GitHub cannot answer still lands back connected, logged without the token", async () => {
    for (const [answer, error] of [
      ["error", "GitHub installations check failed (HTTP 503)"],
      ["malformed", "GitHub installations response unreadable"],
    ] as const) {
      const warnings: Array<{ message: string; extra?: Record<string, unknown> }> = [];
      const { fetchImpl } = github({ access_token: "ghu_usertoken9876" }, 200, 204, answer);
      const { handlers } = handlersWith({ fetchImpl, warn: (message, extra) => warnings.push({ message, extra }) });
      const { state } = await startFlow(handlers);

      const response = await handlers.oauthCallback(callback({ code: "one-time-code", state }), ctx);
      expect(response.headers.get("location")).toBe("/apps?tool=github&github=connected");
      expect(warnings.map((warning) => [warning.message, warning.extra?.error])).toEqual([
        ["GitHub installation check failed after authorization", error],
      ]);
      expect(JSON.stringify(warnings)).not.toContain("ghu_usertoken9876");
    }
  });

  test("a state is used once: replaying the same callback does not reconnect", async () => {
    const { fetchImpl } = github({ access_token: "ghu_usertoken9876" });
    const { handlers, pool } = handlersWith({ fetchImpl });
    const { state } = await startFlow(handlers);
    await handlers.oauthCallback(callback({ code: "c1", state }), ctx);
    const replay = await handlers.oauthCallback(callback({ code: "c2", state }), ctx);
    expect(replay.headers.get("location")).toBe("/explore?type=apps&github=failed&reason=state_expired");
    expect(pool.calls.filter((call) => call.sql.startsWith("INSERT"))).toHaveLength(1);
  });

  test.skipIf(!DB_REACHABLE)(
    "a callback arriving after account deletion disables the user revokes its new token instead of storing it",
    async () => {
      const pool = await getTestPool();
      const email = `github-disabled-${crypto.randomUUID()}@example.test`;
      const user = await pool.query<{ id: string }>(
        "INSERT INTO users (email, name, disabled) VALUES ($1, 'Disabled GitHub', FALSE) RETURNING id",
        [email],
      );
      const userId = user.rows[0]?.id;
      if (!userId) throw new Error("failed to create disabled GitHub callback test user");
      const token = "ghu_disabled_callback_9876";
      const { requests, fetchImpl } = github({ access_token: token });
      const stateStore = memoryStateStore();
      const handlers = createUserGithubConnectionHandlers({
        pool,
        stateStore,
        fetchImpl,
        loadConfig: () => CONFIG,
        log: { warn: () => {} },
      });
      const disabledCtx = { userId } as AuthContext;

      try {
        const started = await handlers.oauthStart(
          new Request("https://studio.example/me/github-connection/oauth/start?return_to=%2Fapps%3Ftool%3Dgithub"),
          disabledCtx,
        );
        const state = new URL(started.headers.get("location") ?? "").searchParams.get("state") ?? "";
        await pool.query("UPDATE users SET disabled = TRUE WHERE id = $1", [userId]);

        const response = await handlers.oauthCallback(callback({ code: "one-time-code", state }), disabledCtx);

        expect(response.headers.get("location")).toBe("/apps?tool=github&github=failed&reason=account_unavailable");
        expect((await pool.query("SELECT 1 FROM user_github_connections WHERE user_id = $1", [userId])).rowCount).toBe(
          0,
        );
        const revoke = requests.at(-1);
        expect(revoke?.url).toBe(`https://api.github.com/applications/${CONFIG.clientId}/grant`);
        expect(revoke?.method).toBe("DELETE");
        expect(JSON.parse(revoke?.body ?? "{}")).toEqual({ access_token: token });
      } finally {
        await pool.query("DELETE FROM users WHERE id = $1", [userId]);
      }
    },
  );

  test("a link someone else started cannot attach your GitHub to their account", async () => {
    const { requests, fetchImpl } = github({ access_token: "ghu_victimtoken" });
    const { handlers, pool } = handlersWith({ fetchImpl });
    const { state } = await startFlow(handlers);

    const response = await handlers.oauthCallback(callback({ code: "c", state }), {
      userId: OTHER_USER_ID,
    } as AuthContext);
    expect(response.headers.get("location")).toBe("/explore?type=apps&github=failed&reason=state_mismatch");
    expect(requests).toHaveLength(0);
    expect(pool.calls).toHaveLength(0);
  });

  test("an App left on expiring tokens is refused instead of connecting for 8 hours", async () => {
    const { fetchImpl } = github({
      access_token: "ghu_expiring",
      expires_in: 28800,
      refresh_token: "ghr_refresh",
      refresh_token_expires_in: 15897600,
    });
    const { handlers, pool } = handlersWith({ fetchImpl });
    const { state } = await startFlow(handlers);
    const response = await handlers.oauthCallback(callback({ code: "c", state }), ctx);
    expect(response.headers.get("location")).toBe("/apps?tool=github&github=failed&reason=token_expires");
    expect(pool.calls).toHaveLength(0);
  });

  test("GitHub's 200-with-error answer and a cancelled approval both fail without storing anything", async () => {
    const bad = handlersWith({ fetchImpl: github({ error: "bad_verification_code" }).fetchImpl });
    const badStart = await startFlow(bad.handlers);
    const badResponse = await bad.handlers.oauthCallback(callback({ code: "stale", state: badStart.state }), ctx);
    expect(badResponse.headers.get("location")).toBe("/apps?tool=github&github=failed&reason=bad_verification_code");

    const denied = handlersWith({ fetchImpl: github({}).fetchImpl });
    const deniedStart = await startFlow(denied.handlers);
    const deniedResponse = await denied.handlers.oauthCallback(
      callback({ error: "access_denied", state: deniedStart.state }),
      ctx,
    );
    expect(deniedResponse.headers.get("location")).toBe("/apps?tool=github&github=failed&reason=access_denied");
    expect([...bad.pool.calls, ...denied.pool.calls]).toHaveLength(0);
  });

  test("a server without the GitHub App says so on the page instead of a dead end", async () => {
    const { handlers, stateStore } = handlersWith({ config: null });
    const start = await handlers.oauthStart(
      new Request("https://studio.example/me/github-connection/oauth/start?return_to=//evil.example"),
      ctx,
    );
    expect(start.headers.get("location")).toBe("/?github=failed&reason=not_configured");
    expect(stateStore.entries.size).toBe(0);

    const view = await (await handlers.get(new Request("https://studio.example"), ctx)).json();
    expect(view).toEqual({ connection: null, oauth_available: false, install_url: null });
  });

  test("a return path that collapses to another host never leaves Studio", async () => {
    const { handlers } = handlersWith({ config: null });
    for (const returnTo of ["/.//evil.example", "/..//evil.example", "/%2e//evil.example", "/a/..//evil.example"]) {
      const start = await handlers.oauthStart(
        new Request(
          `https://studio.example/me/github-connection/oauth/start?return_to=${encodeURIComponent(returnTo)}`,
        ),
        ctx,
      );
      const location = start.headers.get("location") ?? "";
      expect(location.startsWith("//")).toBe(false);
      expect(new URL(location, "https://studio.example").origin).toBe("https://studio.example");
    }
  });

  test("a missing encryption key sends the person back with a code, never the setting's name", async () => {
    delete process.env.SOMIC_SECRET_ENC_KEY;
    const { handlers, stateStore } = handlersWith();
    const response = await handlers.oauthStart(
      new Request("https://studio.example/me/github-connection/oauth/start?return_to=%2Fapps%3Ftool%3Dgithub"),
      ctx,
    );
    const location = response.headers.get("location") ?? "";
    expect(location).toBe("/apps?tool=github&github=failed&reason=encryption_not_configured");
    expect(location).not.toContain("SOMIC_SECRET_ENC_KEY");
    expect(stateStore.entries.size).toBe(0);
  });

  test("a stored token that no longer decrypts reads as needing reconnection instead of failing", async () => {
    const stored = {
      // Sealed for another user, so it cannot be opened as this user's token.
      encrypted_token: encryptUserGithubToken(OTHER_USER_ID, "ghp_other1234"),
      token_last4: "1234",
      github_login: "octocat",
      commit_name: "The Octocat",
      commit_email: "583231+octocat@users.noreply.github.com",
      created_at: "2026-09-28T10:00:00Z",
      updated_at: "2026-09-28T10:00:00Z",
    };
    const handlers = createUserGithubConnectionHandlers({
      pool: { query: async () => ({ rows: [stored] }) } as never,
      stateStore: memoryStateStore(),
      loadConfig: () => CONFIG,
    });
    const response = await handlers.get(new Request("https://studio.example"), ctx);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("ghp_other1234");
    expect(JSON.parse(text).connection).toMatchObject({ status: "needs_reconnect", github_login: "octocat" });
  });

  test("reading and disconnecting touch only the signed-in user's row", async () => {
    const token = "ghu_disconnect_me_9876";
    const { requests, fetchImpl } = github({});
    const { handlers, pool } = handlersWith({ token, fetchImpl });
    expect(await (await handlers.get(new Request("https://studio.example"), ctx)).json()).toEqual({
      connection: null,
      oauth_available: true,
      install_url: CONFIG.installUrl,
    });
    expect(await (await handlers.remove(new Request("https://studio.example"), ctx)).json()).toEqual({
      disconnected: true,
    });
    const revoke = requests.at(-1);
    expect(revoke?.url).toBe(`https://api.github.com/applications/${CONFIG.clientId}/grant`);
    expect(revoke?.method).toBe("DELETE");
    expect(revoke?.headers.get("authorization")).toBe(
      `Basic ${Buffer.from(`${CONFIG.clientId}:${CONFIG.clientSecret}`).toString("base64")}`,
    );
    expect(revoke?.headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(revoke?.body ?? "{}")).toEqual({ access_token: token });
    expect(pool.calls.map((call) => call.params)).toEqual([[USER_ID], [USER_ID], [USER_ID]]);
  });

  test("a failed GitHub revoke still disconnects locally and never logs the token", async () => {
    const token = "ghu_never_log_this_1234";
    const warnings: Array<{ message: string; extra?: Record<string, unknown> }> = [];
    const { fetchImpl } = github({}, 200, 503);
    const { handlers, pool } = handlersWith({
      token,
      fetchImpl,
      warn: (message, extra) => warnings.push({ message, extra }),
    });

    expect(await (await handlers.remove(new Request("https://studio.example"), ctx)).json()).toEqual({
      disconnected: true,
    });
    expect(pool.calls.some((call) => call.sql.startsWith("DELETE FROM user_github_connections"))).toBe(true);
    expect(JSON.stringify(warnings)).not.toContain(token);
    expect(warnings).toEqual([
      {
        message: "GitHub grant revoke failed; deleting the local connection",
        extra: {
          reason: "request_failed",
          error_name: "GithubGrantHttpError",
          status: 503,
          user_id: USER_ID,
        },
      },
    ]);
  });
});

describe("GitHub App settings on the worker", () => {
  const complete = {
    GITHUB_OAUTH_CLIENT_ID: " Iv23liClientId ",
    GITHUB_OAUTH_CLIENT_SECRET: "secret",
    GITHUB_OAUTH_REDIRECT_URI: "https://studio.example/api/me/github-connection/oauth/callback",
    GITHUB_APP_SLUG: "awesomic-studio",
  };

  test("all four values make a config with the App's install page", () => {
    expect(loadGithubOAuthConfig(complete)).toEqual({
      clientId: "Iv23liClientId",
      clientSecret: "secret",
      redirectUri: complete.GITHUB_OAUTH_REDIRECT_URI,
      installUrl: "https://github.com/apps/awesomic-studio/installations/new",
    });
  });

  test("a missing value or a slug that is not a slug leaves GitHub unconfigured", () => {
    for (const key of Object.keys(complete)) {
      expect(loadGithubOAuthConfig({ ...complete, [key]: "" })).toBeNull();
    }
    expect(loadGithubOAuthConfig({ ...complete, GITHUB_APP_SLUG: "../evil" })).toBeNull();
    expect(loadGithubOAuthConfig({ ...complete, GITHUB_OAUTH_REDIRECT_URI: "not a url" })).toBeNull();
  });
});
