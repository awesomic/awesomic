/**
 * P1 — proves both proven credential channels are closed:
 *
 * (a) Error events: a synthesized event driven through the REAL init path —
 *     `initSentry()` resolves `BunOptions`, and this test calls the actual
 *     registered `beforeSend` off `getLastInitOptions()`, not a hand-rolled
 *     copy of the scrub logic.
 * (b) Logs: covered in `api/middleware/__tests__/error-handler.test.ts`
 *     ("redacts a credential URL quoted inside the logged err attribute"),
 *     which drives `withErrorHandler` → `createLogger` → the entry object
 *     `emitSentryLog` receives, asserting on the `err` attribute specifically.
 *
 * Every "before" assertion in the descriptions below documents the red-on-
 * `origin/main` behaviour this test would have observed prior to this PR —
 * `origin/main` has no `beforeSend` at all, so every field this suite checks
 * would have reached Sentry unredacted.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { ErrorEvent, EventHint } from "@sentry/bun";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createFigmaOAuthRoutes, getFigmaOAuthAccessToken } from "@/api/routes/figma-oauth.ts";
import { _resetKeyCacheForTests, encryptSecret } from "@/lib/secret-crypto.ts";
import { getLastInitOptions, initSentry, resolveSentryConfig } from "../sentry.ts";

const TEST_HINT: EventHint = {};

/** Resolve a fresh config and re-run `initSentry` so `getLastInitOptions()` reflects it. */
function currentBeforeSend(): (
  event: ErrorEvent,
  hint: EventHint,
) => ErrorEvent | null | PromiseLike<ErrorEvent | null> {
  const config = resolveSentryConfig({
    SENTRY_DSN: "https://key@example.ingest.sentry.io/1",
    SENTRY_ENABLED: "false", // never actually calls Sentry.init / talks to the network
  });
  initSentry(config);
  const options = getLastInitOptions();
  if (!options?.beforeSend) {
    throw new Error("initSentry() did not register a beforeSend hook — seam is broken");
  }
  return options.beforeSend;
}

/**
 * Run the real registered beforeSend and unwrap the (possibly async) result.
 * `ErrorEvent extends Event` with a required `type: undefined` discriminant;
 * callers only need to specify the fields under test.
 */
async function runBeforeSend(event: Omit<ErrorEvent, "type">): Promise<ErrorEvent | null> {
  const beforeSend = currentBeforeSend();
  return await beforeSend({ ...event, type: undefined }, TEST_HINT);
}

async function runBeforeSendTransaction(event: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  currentBeforeSend();
  const beforeSendTransaction = getLastInitOptions()?.beforeSendTransaction;
  if (!beforeSendTransaction) throw new Error("initSentry() did not register a beforeSendTransaction hook");
  return (await beforeSendTransaction(event as unknown as Parameters<typeof beforeSendTransaction>[0], {})) as Record<
    string,
    unknown
  > | null;
}

describe("Sentry error-event beforeSend — credential scrub", () => {
  test("registers a beforeSend hook on the resolved init options", () => {
    // Seam check: origin/main has no beforeSend at all, so
    // `options.beforeSend` was `undefined` there — this line alone was red.
    const config = resolveSentryConfig({ SENTRY_DSN: "https://key@example.ingest.sentry.io/1" });
    initSentry(config);
    expect(typeof getLastInitOptions()?.beforeSend).toBe("function");
  });

  test("redacts a credential from request.url", async () => {
    const event: Omit<ErrorEvent, "type"> = {
      request: { url: "https://studio.example/api/events?access_token=super-secret-jwt" },
    };
    const result = await runBeforeSend(event);
    expect(JSON.stringify(result)).not.toContain("super-secret-jwt");
    expect(result?.request?.url).toContain("access_token=REDACTED");
  });

  test("redacts OAuth callback credentials from request.url while preserving ordinary query context", async () => {
    const event: Omit<ErrorEvent, "type"> = {
      request: {
        url: "https://studio.example/api/integrations/figma/oauth/callback?code=FAKE_OAUTH_CODE&state=FAKE_OAUTH_STATE&client_secret=FAKE_CLIENT_SECRET&page=settings",
      },
    };
    const result = await runBeforeSend(event);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("FAKE_OAUTH_CODE");
    expect(serialized).not.toContain("FAKE_OAUTH_STATE");
    expect(serialized).not.toContain("FAKE_CLIENT_SECRET");
    expect(result?.request?.url).toContain("code=REDACTED");
    expect(result?.request?.url).toContain("state=REDACTED");
    expect(result?.request?.url).toContain("client_secret=REDACTED");
    expect(result?.request?.url).toContain("page=settings");
  });

  test("redacts OAuth callback credentials from every request.query_string shape", async () => {
    const events: Array<Omit<ErrorEvent, "type">> = [
      {
        request: {
          url: "https://studio.example/api/integrations/figma/oauth/callback",
          query_string: "code=FAKE_STRING_CODE&state=FAKE_STRING_STATE&client_secret=FAKE_STRING_SECRET&page=settings",
        },
      },
      {
        request: {
          url: "https://studio.example/api/integrations/figma/oauth/callback",
          query_string: {
            code: "FAKE_OBJECT_CODE",
            state: "FAKE_OBJECT_STATE",
            client_secret: "FAKE_OBJECT_SECRET",
            page: "settings",
          },
        },
      },
      {
        request: {
          url: "https://studio.example/api/integrations/figma/oauth/callback",
          query_string: [
            ["code", "FAKE_TUPLE_CODE"],
            ["state", "FAKE_TUPLE_STATE"],
            ["client_secret", "FAKE_TUPLE_SECRET"],
            ["page", "settings"],
          ],
        },
      },
    ];

    for (const event of events) {
      const result = await runBeforeSend(event);
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain("FAKE_");
      expect(serialized).toContain("REDACTED");
      expect(serialized).toContain("settings");
    }
  });

  test("redacts request.query_string given as a plain string", async () => {
    const event: Omit<ErrorEvent, "type"> = {
      request: { url: "https://studio.example/api/events", query_string: "access_token=super-secret-jwt&seq=1" },
    };
    const result = await runBeforeSend(event);
    expect(JSON.stringify(result)).not.toContain("super-secret-jwt");
    expect(result?.request?.query_string).toContain("access_token=REDACTED");
    expect(result?.request?.query_string).toContain("seq=1");
  });

  test("redacts request.query_string given as an object", async () => {
    const event: Omit<ErrorEvent, "type"> = {
      request: {
        url: "https://studio.example/api/events",
        query_string: { access_token: "super-secret-jwt", seq: "1" },
      },
    };
    const result = await runBeforeSend(event);
    expect(JSON.stringify(result)).not.toContain("super-secret-jwt");
    expect((result?.request?.query_string as Record<string, string>).access_token).toBe("REDACTED");
    expect((result?.request?.query_string as Record<string, string>).seq).toBe("1");
  });

  test("redacts request.query_string given as a tuple list", async () => {
    const event: Omit<ErrorEvent, "type"> = {
      request: {
        url: "https://studio.example/api/events",
        query_string: [
          ["access_token", "super-secret-jwt"],
          ["seq", "1"],
        ],
      },
    };
    const result = await runBeforeSend(event);
    expect(JSON.stringify(result)).not.toContain("super-secret-jwt");
    const pairs = result?.request?.query_string as Array<[string, string]>;
    expect(pairs).toContainEqual(["access_token", "REDACTED"]);
    expect(pairs).toContainEqual(["seq", "1"]);
  });

  test("redacts authorization, cookie, and proxy-authorization headers case-insensitively", async () => {
    const event: Omit<ErrorEvent, "type"> = {
      request: {
        url: "https://studio.example/api/events",
        headers: {
          Authorization: "Bearer super-secret-jwt",
          COOKIE: "session=super-secret-cookie",
          "Proxy-Authorization": "Basic super-secret-basic",
          "x-request-id": "req-1",
        },
      },
    };
    const result = await runBeforeSend(event);
    expect(JSON.stringify(result)).not.toContain("super-secret");
    expect(result?.request?.headers?.Authorization).toBe("REDACTED");
    expect(result?.request?.headers?.COOKIE).toBe("REDACTED");
    expect(result?.request?.headers?.["Proxy-Authorization"]).toBe("REDACTED");
    expect(result?.request?.headers?.["x-request-id"]).toBe("req-1");
  });

  // Regression: the first revision of the allowlist held only `authorization`,
  // `cookie`, and `proxy-authorization`, so an error raised while handling a request
  // authenticated by an API-key header shipped that key to Sentry verbatim.
  // `x-api-key` is this repo's own inbound convention (15 call sites), which makes
  // this the likeliest credential header to appear on a real event here.
  test("redacts API-key credential headers, case-insensitively", async () => {
    const event: Omit<ErrorEvent, "type"> = {
      request: {
        url: "https://studio.example/api/events",
        headers: {
          "X-Api-Key": "super-secret-api-key",
          "anthropic-api-key": "super-secret-anthropic-key",
          "X-Figma-Token": "super-secret-figma-token",
          "x-access-token": "super-secret-access-token",
          "content-type": "application/json",
        },
      },
    };
    const result = await runBeforeSend(event);
    expect(JSON.stringify(result)).not.toContain("super-secret");
    expect(result?.request?.headers?.["X-Api-Key"]).toBe("REDACTED");
    expect(result?.request?.headers?.["anthropic-api-key"]).toBe("REDACTED");
    expect(result?.request?.headers?.["X-Figma-Token"]).toBe("REDACTED");
    expect(result?.request?.headers?.["x-access-token"]).toBe("REDACTED");
    expect(result?.request?.headers?.["content-type"]).toBe("application/json");
  });

  // Regression, round 3: `stripe-signature` authenticates both Stripe webhook
  // handlers, and both mount through `withErrorHandler`, so a 500 in either put
  // the signature on a Sentry error event.
  //
  // Two rounds of review each found one more missing name — first `x-api-key`,
  // then this. A hand-maintained list loses that race by construction, so the
  // policy is now a suffix rule plus the explicit set, and this test pins both
  // halves: unlisted credential-suffixed headers are caught, ordinary headers
  // are left alone.
  test("redacts credential-suffixed headers it was never explicitly told about, and leaves ordinary headers intact", async () => {
    const event: Omit<ErrorEvent, "type"> = {
      request: {
        url: "https://studio.example/api/webhooks/stripe",
        headers: {
          "Stripe-Signature": "t=1,v1=super-secret-stripe-sig",
          "X-Hub-Signature-256": "sha256=super-secret-hub-sig",
          "x-vendor-nobody-listed-token": "super-secret-unlisted",
          "x-request-id": "req-42",
          "content-type": "application/json",
          "cf-ray": "abc-DFW",
        },
      },
    };
    const result = await runBeforeSend(event);
    expect(JSON.stringify(result)).not.toContain("super-secret");
    expect(result?.request?.headers?.["Stripe-Signature"]).toBe("REDACTED");
    expect(result?.request?.headers?.["X-Hub-Signature-256"]).toBe("REDACTED");
    expect(result?.request?.headers?.["x-vendor-nobody-listed-token"]).toBe("REDACTED");
    expect(result?.request?.headers?.["x-request-id"]).toBe("req-42");
    expect(result?.request?.headers?.["content-type"]).toBe("application/json");
    expect(result?.request?.headers?.["cf-ray"]).toBe("abc-DFW");
  });

  test("redacts the parsed request.cookies map, separate from the header", async () => {
    const event: Omit<ErrorEvent, "type"> = {
      request: {
        url: "https://studio.example/api/events",
        cookies: { session: "super-secret-cookie-value", theme: "dark" },
      },
    };
    const result = await runBeforeSend(event);
    expect(JSON.stringify(result)).not.toContain("super-secret-cookie-value");
    expect(result?.request?.cookies?.session).toBe("REDACTED");
    expect(result?.request?.cookies?.theme).toBe("REDACTED");
  });

  // `sendDefaultPii: false` suppresses the SDK's default WRITE of `data`, not
  // the read: the request-data integration's include resolver hardcodes
  // `data: true` and copies the body unfiltered regardless. This field is
  // where an arbitrary payload (an OAuth exchange body, a login POST) rides
  // along — the acceptance bar requires this test populate it explicitly and
  // prove it was red before this PR, because `origin/main` never touched it.
  test("redacts request.data (the request body) — red on origin/main", async () => {
    const event: Omit<ErrorEvent, "type"> = {
      request: {
        url: "https://studio.example/api/oauth/callback",
        data: { grant_type: "authorization_code", client_secret: "super-secret-client-secret", code: "abc" },
      },
    };
    const result = await runBeforeSend(event);
    expect(JSON.stringify(result)).not.toContain("super-secret-client-secret");
    expect(result?.request?.data).toBe("REDACTED");
  });

  // Same reasoning as `data` above — `request.env` is dropped wholesale.
  // The acceptance bar requires this field be populated with a credential and
  // proven red on origin/main specifically.
  test("drops request.env entirely — red on origin/main", async () => {
    const event: Omit<ErrorEvent, "type"> = {
      request: {
        url: "https://studio.example/api/events",
        env: { HTTP_AUTHORIZATION: "Bearer super-secret-env-token" },
      },
    };
    const result = await runBeforeSend(event);
    expect(JSON.stringify(result)).not.toContain("super-secret-env-token");
    expect(result?.request?.env).toBeUndefined();
  });

  test("redacts a credential URL quoted in the exception value", async () => {
    const event: Omit<ErrorEvent, "type"> = {
      exception: {
        values: [
          {
            type: "Error",
            value: "fetch failed: https://api.example.com/webhook?access_token=super-secret-jwt",
          },
        ],
      },
    };
    const result = await runBeforeSend(event);
    expect(JSON.stringify(result)).not.toContain("super-secret-jwt");
    expect(result?.exception?.values?.[0]?.value).toContain("access_token=REDACTED");
  });

  test("redacts a credential URL quoted in the top-level event message", async () => {
    const event: Omit<ErrorEvent, "type"> = {
      message: "Unhandled: https://api.example.com/webhook?token=super-secret-jwt",
    };
    const result = await runBeforeSend(event);
    expect(JSON.stringify(result)).not.toContain("super-secret-jwt");
    expect(result?.message).toContain("token=REDACTED");
  });

  test("scrubs every field at once on a fully-populated event", async () => {
    const event: Omit<ErrorEvent, "type"> = {
      message: "failed at https://api.example.com/x?token=leak-msg",
      request: {
        url: "https://studio.example/api/events?access_token=leak-url",
        query_string: "access_token=leak-qs",
        headers: { authorization: "Bearer leak-header" },
        cookies: { session: "leak-cookie" },
        data: { password: "leak-data" },
        env: { SECRET: "leak-env" },
      },
      exception: { values: [{ type: "Error", value: "boom at https://x/?token=leak-exc" }] },
    };
    const result = await runBeforeSend(event);
    const serialized = JSON.stringify(result);
    for (const leak of [
      "leak-msg",
      "leak-url",
      "leak-qs",
      "leak-header",
      "leak-cookie",
      "leak-data",
      "leak-env",
      "leak-exc",
    ]) {
      expect(serialized).not.toContain(leak);
    }
  });

  test("leaves an event with no credentials unchanged in shape", async () => {
    const event: Omit<ErrorEvent, "type"> = {
      message: "plain failure",
      request: { url: "https://studio.example/api/events?seq=1" },
    };
    const result = await runBeforeSend(event);
    expect(result?.message).toBe("plain failure");
    expect(result?.request?.url).toBe("https://studio.example/api/events?seq=1");
  });
});

describe("Sentry error-event beforeSend — OAuth callback query", () => {
  test("redacts a leading-? query string and HTTP breadcrumb URLs on an error event", async () => {
    const result = await runBeforeSend({
      request: {
        url: "https://studio.example/api/auth/google/callback",
        query_string: "?code=FAKE_ERR_QUERY_CODE&state=FAKE_ERR_QUERY_STATE",
      },
      breadcrumbs: [
        {
          category: "http",
          data: {
            url: "https://studio.example/api/auth/native/callback?code=FAKE_ERR_CRUMB_CODE",
            "http.query": "?code=FAKE_ERR_CRUMB_QUERY",
          },
        },
      ],
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("FAKE_");
    expect(result?.request?.query_string).toBe("?code=REDACTED&state=REDACTED");
  });
});

describe("Sentry transaction beforeSend — credential scrub", () => {
  test("redacts callback codes and state from the transaction request, name, and span URL data", async () => {
    const transaction = {
      type: "transaction",
      transaction: "GET /api/auth/native/callback?code=FAKE_NAME_CODE&state=FAKE_NAME_STATE",
      request: {
        url: "https://studio.example/api/auth/native/callback?code=FAKE_REQUEST_CODE&state=FAKE_REQUEST_STATE",
        // The Bun server integration copies `url.search`, leading `?` included.
        query_string: "?code=FAKE_QUERY_CODE&state=FAKE_QUERY_STATE&page=login",
        headers: { cookie: "FAKE_COOKIE" },
        cookies: { session: "FAKE_SESSION" },
        data: { code: "FAKE_BODY_CODE" },
      },
      contexts: {
        // An outgoing span's `http.target` is the raw request path; an encoded name is still `code`.
        trace: { data: { "http.target": "/api/auth/google/callback?co%64e=FAKE_TRACE_CODE&state=FAKE_TRACE_STATE" } },
      },
      spans: [
        {
          span_id: "1234567890abcdef",
          trace_id: "1234567890abcdef1234567890abcdef",
          start_timestamp: 1,
          timestamp: 2,
          data: {
            "url.full": "https://studio.example/api/auth/google/callback?code=FAKE_SPAN_CODE&state=FAKE_SPAN_STATE",
            "url.query": "code=FAKE_URL_QUERY_CODE&state=FAKE_URL_QUERY_STATE&page=login",
            // Sentry's own HTTP spans keep the leading `?` on `http.query`.
            "http.query": "?code=FAKE_HTTP_QUERY_CODE&state=FAKE_HTTP_QUERY_STATE",
            // A proxied outgoing request path can start with `//`.
            "http.target": "//callback?co%64e=FAKE_DOUBLE_SLASH_CODE&state=FAKE_DOUBLE_SLASH_STATE",
            "http.url": "https://studio.example/api/auth/native/callback?code=FAKE_HTTP_CODE&state=FAKE_HTTP_STATE",
          },
        },
      ],
      breadcrumbs: [
        {
          category: "http",
          message: "GET https://accounts.example/token?code=FAKE_CRUMB_MESSAGE_CODE",
          data: {
            url: "https://studio.example/api/auth/google/callback?code=FAKE_CRUMB_URL_CODE",
            "http.query": "?code=FAKE_CRUMB_QUERY_CODE&state=FAKE_CRUMB_QUERY_STATE",
          },
        },
      ],
      start_timestamp: 1,
      timestamp: 2,
    };

    const result = await runBeforeSendTransaction(transaction);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("FAKE_");
    expect(serialized).toContain("code=REDACTED");
    expect(serialized).toContain("state=REDACTED");
    expect(serialized).toContain("page=login");
    expect((result?.spans as Array<{ data: Record<string, string> }>)[0]?.data["http.query"]).toBe(
      "?code=REDACTED&state=REDACTED",
    );
    expect((result?.request as { query_string: string }).query_string).toBe("?code=REDACTED&state=REDACTED&page=login");
  });
});

/**
 * Case (c) — OAuth: figma-oauth.ts:216 (token exchange) and :393 (refresh)
 * each interpolated a raw Figma token-endpoint response body into a
 * `console.warn` call. `captureConsoleIntegration({ levels: ["error", "warn"] })`
 * (`sentry.ts`) turns BOTH levels into a filed Sentry Issue, so `console.warn`
 * is exactly as much a credential-exfil surface as `console.error` — but
 * `tools/browser/__tests__/browse-core.test.ts`'s `captureIssueSink()` spies
 * `console.error` specifically. Reusing that pattern unchanged against these
 * two sites would pass vacuously on `origin/main` (nothing ever calls
 * `console.error` here) and prove nothing, so this spies `console.warn`.
 */
function captureWarnSink() {
  const spy = spyOn(console, "warn").mockImplementation(() => {});
  return {
    calls: () => spy.mock.calls as unknown[][],
    restore: () => spy.mockRestore(),
  };
}

/** The signed-in user who started the flow; matches each test state record. */
const FIGMA_STARTER_CTX = { userId: "user-1" } as AuthContext;

const FIGMA_ENV_KEYS = [
  "FIGMA_OAUTH_CLIENT_ID",
  "FIGMA_OAUTH_CLIENT_SECRET",
  "FIGMA_OAUTH_REDIRECT_URI",
  "FIGMA_PAT_ENC_KEY",
] as const;

function configureFigmaOAuthEnv(): void {
  process.env.FIGMA_OAUTH_CLIENT_ID = "test-client-id";
  process.env.FIGMA_OAUTH_CLIENT_SECRET = "test-client-secret";
  process.env.FIGMA_OAUTH_REDIRECT_URI = "https://studio.example/api/integrations/figma/oauth/callback";
  process.env.FIGMA_PAT_ENC_KEY = "2".repeat(64);
  _resetKeyCacheForTests();
}

describe("figma-oauth — no raw token-endpoint body in a captured console level", () => {
  const origFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = origFetch;
    for (const key of FIGMA_ENV_KEYS) delete process.env[key];
    _resetKeyCacheForTests();
  });

  test("token-exchange path (figma-oauth.ts:216) never logs the raw response body", async () => {
    configureFigmaOAuthEnv();
    const warnSink = captureWarnSink();

    const state = "test-state-token-exchange";
    const stateRecord = { user_id: "user-1", verifier: "verifier-1", ui_return_path: "/team-settings" };
    const fakeRedis = {
      getdel: async (key: string) => (key.includes(state) ? JSON.stringify(stateRecord) : null),
    };
    const fakePool = { query: async () => ({ rows: [] }) };

    globalThis.fetch = (async (url: string | URL) => {
      const target = url.toString();
      if (target.includes("api.figma.com/v1/oauth/token")) {
        // Figma's real error responses can echo request params, including
        // the client_secret this worker just sent — a fake, obviously-not-real
        // value stands in for that here.
        return new Response(
          JSON.stringify({ error: "invalid_grant", client_secret: "FAKE_LEAKED_CLIENT_SECRET_abc123" }),
          { status: 400 },
        );
      }
      throw new Error(`unexpected fetch to ${target}`);
    }) as typeof fetch;

    const routes = createFigmaOAuthRoutes({ pool: fakePool as never, redis: fakeRedis as never });
    const req = new Request(`https://studio.example/api/integrations/figma/oauth/callback?code=abc&state=${state}`);
    const res = await routes.oauthCallback(req, FIGMA_STARTER_CTX);

    expect(res.status).toBe(302); // failed redirect, not a throw
    expect(warnSink.calls().length).toBeGreaterThan(0);
    const serializedCalls = JSON.stringify(warnSink.calls());
    expect(serializedCalls).not.toContain("FAKE_LEAKED_CLIENT_SECRET_abc123");
    expect(serializedCalls).not.toContain("invalid_grant");

    warnSink.restore();
  });

  test("atomically consumes a callback state so concurrent callbacks exchange once", async () => {
    configureFigmaOAuthEnv();
    const state = "concurrent-state";
    const stateRecord = { user_id: "user-1", verifier: "verifier-1", ui_return_path: "/team-settings" };
    let available = true;
    let exchanges = 0;
    const fakeRedis = {
      getdel: async (key: string) => {
        if (!key.includes(state) || !available) return null;
        available = false;
        return JSON.stringify(stateRecord);
      },
    };
    const fakePool = { query: async () => ({ rows: [] }) };
    globalThis.fetch = (async (url: string | URL) => {
      if (url.toString().includes("api.figma.com/v1/oauth/token")) {
        exchanges += 1;
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      }
      throw new Error(`unexpected fetch to ${url.toString()}`);
    }) as typeof fetch;
    const routes = createFigmaOAuthRoutes({ pool: fakePool as never, redis: fakeRedis as never });
    const request = () =>
      routes.oauthCallback(
        new Request(`https://studio.example/api/integrations/figma/oauth/callback?code=abc&state=${state}`),
        FIGMA_STARTER_CTX,
      );
    const [winner, loser] = await Promise.all([request(), request()]);
    expect(exchanges).toBe(1);
    expect(winner.headers.get("location")).toContain("reason=token_400");
    expect(loser.headers.get("location")).toContain("reason=state_expired");
  });

  test("refresh path (figma-oauth.ts:393) never logs the raw response body", async () => {
    configureFigmaOAuthEnv();
    const warnSink = captureWarnSink();

    const userId = "user-2";
    const encryptedRefreshToken = encryptSecret("FAKE_REFRESH_TOKEN_xyz789");
    const fakePool = {
      query: async () => ({
        rows: [
          {
            access_token: encryptSecret("FAKE_STALE_ACCESS_TOKEN"),
            refresh_token: encryptedRefreshToken,
            // Already expired, so getFigmaOAuthAccessToken takes the refresh branch.
            expires_at: new Date(Date.now() - 1000),
          },
        ],
      }),
    };

    globalThis.fetch = (async (url: string | URL) => {
      const target = url.toString();
      if (target.includes("api.figma.com/v1/oauth/token")) {
        return new Response(
          JSON.stringify({ error: "invalid_grant", refresh_token: "FAKE_LEAKED_REFRESH_TOKEN_def456" }),
          { status: 400 },
        );
      }
      throw new Error(`unexpected fetch to ${target}`);
    }) as typeof fetch;

    const result = await getFigmaOAuthAccessToken(fakePool as never, userId);

    expect(result).toBeNull();
    expect(warnSink.calls().length).toBeGreaterThan(0);
    const serializedCalls = JSON.stringify(warnSink.calls());
    expect(serializedCalls).not.toContain("FAKE_LEAKED_REFRESH_TOKEN_def456");
    expect(serializedCalls).not.toContain("invalid_grant");

    warnSink.restore();
  });
});
