/**
 * Direct Google/LinkedIn/Facebook login end to end against a REAL Postgres, through the real
 * `createAuthHandlers` start and callback: the browser's start → provider → callback round trip
 * with the state cookie it set, the real ladder, and the real session issuer. Only the providers
 * are faked — a `fetch` that plays their token endpoint, Graph `/me` and JWKS, with ID tokens
 * really signed by a test key. Redis is real so the production confirmation Lua runs here.
 *
 * Proves what is specific to the direct routes: no Marketplace call anywhere, the identity row
 * keyed on the provider the person chose, continuity for an identity the Marketplace broker
 * wrote, an app-scoped LinkedIn subject reaching an existing verified account through its
 * verified email, Facebook's email never creating or linking an account, and the route-level
 * refusals (cancel, missing state cookie, replay, unconfigured). The ladder's full branch matrix
 * is proven provider-agnostically in `auth/oauth/__tests__/oauth-core.db.test.ts`.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import Redis from "ioredis";
import { getTestPool, isDbReachable, teardownPool } from "@/__tests__/setup.ts";
import type { DirectLoginProvider } from "@/auth/oauth/direct-login-providers.ts";
import { emailConfirmationEmailKey, emailConfirmationKey, sha256Hex } from "@/auth/oauth/email-confirmation.ts";
import { oauthStateKey } from "@/auth/oauth/oauth-core.ts";
import type { PgPool } from "@/db/pool.ts";
import { overrideLogLevelForTest } from "@/shared/logger.ts";
import { createOidcTestSigner, type OidcTestSigner } from "../../../auth/oauth/__tests__/oidc-test-signer.ts";
import { rejectCrossSiteCookieWrite } from "../../middleware/cross-site-write-guard.ts";
import { createAuthHandlers } from "../auth.ts";
import { nativeLoginCodeKey } from "../native-login-exchange.ts";

overrideLogLevelForTest("error");

const redisUrl = process.env.REDIS_URL;
const redisAvailable = await (async () => {
  if (!redisUrl) return false;
  const probe = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await probe.connect();
    await probe.ping();
    return true;
  } catch {
    return false;
  } finally {
    probe.disconnect();
  }
})();
const available = (await isDbReachable()) && redisAvailable;

const APP_ORIGIN = "https://studio.test";
const ENV: Record<string, string> = {
  PUBLIC_APP_URL: APP_ORIGIN,
  GOOGLE_OAUTH_CLIENT_ID: "google-client",
  GOOGLE_OAUTH_CLIENT_SECRET: "google-secret", // gitleaks:allow — fixture
  LINKEDIN_OAUTH_CLIENT_ID: "linkedin-client",
  LINKEDIN_OAUTH_CLIENT_SECRET: "linkedin-secret", // gitleaks:allow — fixture
  FACEBOOK_OAUTH_CLIENT_ID: "facebook-app",
  FACEBOOK_OAUTH_CLIENT_SECRET: "facebook-secret", // gitleaks:allow — fixture
};
const ENV_KEYS = [...Object.keys(ENV), ...Object.keys(process.env).filter((k) => k.startsWith("MARKETPLACE_"))];

let pool: PgPool;
let signer: OidcTestSigner;
const userIds: string[] = [];
const marketplaceConnectionIds: string[] = [];
const marketplaceTeamIds: string[] = [];
const savedEnv: Record<string, string | undefined> = {};
const originalFetch = globalThis.fetch;

/** What the faked provider answers for the next exchange. */
interface ProviderIdentity {
  sub: string;
  email?: string;
  emailVerified?: boolean | string;
  name?: string;
}
let nextIdentity: ProviderIdentity;
/** Every URL the server fetched during a test — proof no Marketplace host is involved. */
let fetched: string[];
/** The nonce the last Google authorize URL carried, which the faked Google echoes in its ID token. */
let lastGoogleNonce: string | undefined;

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

async function fakeProviders(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = String(input);
  fetched.push(url.split("?")[0] ?? url);
  const id = nextIdentity;
  if (url === "https://www.googleapis.com/oauth2/v3/certs" || url === "https://www.linkedin.com/oauth/openid/jwks") {
    return Response.json(signer.jwks);
  }
  if (url === "https://oauth2.googleapis.com/token") {
    const form = new URLSearchParams(String(init?.body));
    if (!form.get("code_verifier")) return new Response("missing verifier", { status: 400 });
    const idToken = await signer.sign({
      iss: "https://accounts.google.com",
      aud: ENV.GOOGLE_OAUTH_CLIENT_ID,
      sub: id.sub,
      email: id.email,
      email_verified: id.emailVerified ?? true,
      name: id.name,
      nonce: lastGoogleNonce,
      iat: nowSeconds(),
      exp: nowSeconds() + 300,
    });
    return Response.json({ id_token: idToken, access_token: "google-at" });
  }
  if (url === "https://www.linkedin.com/oauth/v2/accessToken") {
    const idToken = await signer.sign({
      iss: "https://www.linkedin.com/oauth",
      aud: ENV.LINKEDIN_OAUTH_CLIENT_ID,
      sub: id.sub,
      email: id.email,
      email_verified: id.emailVerified ?? "true",
      name: id.name,
      iat: nowSeconds(),
      exp: nowSeconds() + 300,
    });
    return Response.json({ id_token: idToken, access_token: "linkedin-at" });
  }
  if (/^https:\/\/graph\.facebook\.com\/v[\d.]+\/oauth\/access_token$/.test(url)) {
    return Response.json({ access_token: "facebook-at", token_type: "bearer" });
  }
  if (/^https:\/\/graph\.facebook\.com\/v[\d.]+\/me\?/.test(url)) {
    return Response.json({ id: id.sub, name: id.name, ...(id.email ? { email: id.email } : {}) });
  }
  return new Response("unexpected upstream", { status: 599 });
}

let store: Redis;
let handlers: ReturnType<typeof createAuthHandlers>;

beforeAll(async () => {
  if (!available) return;
  pool = await getTestPool();
  store = new Redis(redisUrl as string, { lazyConnect: true, maxRetriesPerRequest: 1 });
  await store.connect();
  signer = await createOidcTestSigner();
});

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, ENV);
  fetched = [];
  lastGoogleNonce = undefined;
  globalThis.fetch = fakeProviders as typeof fetch;
  if (available) handlers = createAuthHandlers(pool, store, { openAiAdsConfig: null });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

afterAll(async () => {
  if (!available) return;
  await pool.query("DELETE FROM sessions WHERE user_id = ANY($1::uuid[])", [userIds]);
  await pool.query("DELETE FROM user_sign_ins WHERE user_id = ANY($1::uuid[])", [userIds]);
  await pool.query("DELETE FROM marketplace_identities WHERE user_id = ANY($1::uuid[])", [userIds]);
  await pool.query("DELETE FROM marketplace_connections WHERE id = ANY($1::uuid[])", [marketplaceConnectionIds]);
  await pool.query("DELETE FROM memberships WHERE user_id = ANY($1::uuid[])", [userIds]);
  await pool.query("DELETE FROM teams WHERE id = ANY($1::uuid[])", [marketplaceTeamIds]);
  await pool.query("DELETE FROM teams WHERE slug = ANY($1::text[])", [userIds.map((id) => `personal-${id}`)]);
  await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [userIds]);
  store.disconnect();
  await teardownPool();
});

function uniqueEmail(): string {
  return `direct-${crypto.randomUUID()}@example.com`;
}

async function seedUser(opts: { email: string; emailVerified?: boolean; disabled?: boolean }): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, name, email_verified, disabled)
     VALUES ($1, NULL, 'Seeded', $2, $3) RETURNING id`,
    [opts.email, opts.emailVerified ?? true, opts.disabled ?? false],
  );
  const id = result.rows[0]?.id as string;
  userIds.push(id);
  return id;
}

async function seedIdentity(userId: string, provider: string, sub: string, email: string): Promise<void> {
  await pool.query(
    `INSERT INTO user_oauth_identities (user_id, provider, provider_user_id, email) VALUES ($1, $2, $3, $4)`,
    [userId, provider, sub, email],
  );
}

/** The browser's `GET /api/auth/<provider>/start`: the provider redirect and the state cookie it set. */
async function start(provider: DirectLoginProvider, returnTo = "/recents", codeChallenge?: string) {
  const query = new URLSearchParams({ return_to: returnTo });
  if (codeChallenge !== undefined) query.set("code_challenge", codeChallenge);
  const res = await handlers.handleDirectOAuthStart(new Request(`${APP_ORIGIN}/api/auth/${provider}/start?${query}`));
  const location = new URL(res.headers.get("location") ?? "about:blank");
  const setCookie = res.headers.get("set-cookie") ?? "";
  if (provider === "google") lastGoogleNonce = location.searchParams.get("nonce") ?? undefined;
  return { res, location, state: location.searchParams.get("state") ?? "", cookie: setCookie.split(";")[0] ?? "" };
}

/** The provider's redirect back to `GET /api/auth/<provider>/callback`. */
function callback(provider: DirectLoginProvider, query: string, cookie: string) {
  return handlers.handleDirectOAuthCallback(
    new Request(`${APP_ORIGIN}/api/auth/${provider}/callback?${query}`, { headers: { cookie } }),
  );
}

/** A full sign-in round trip as `identity`. */
async function signIn(provider: DirectLoginProvider, identity: ProviderIdentity, returnTo?: string) {
  nextIdentity = identity;
  const begun = await start(provider, returnTo);
  return callback(provider, `code=auth-code&state=${begun.state}`, begun.cookie);
}

async function identityOwner(provider: string, sub: string): Promise<string | undefined> {
  const r = await pool.query<{ user_id: string }>(
    "SELECT user_id FROM user_oauth_identities WHERE provider = $1 AND provider_user_id = $2",
    [provider, sub],
  );
  return r.rows[0]?.user_id;
}

async function userIdByEmail(email: string): Promise<string | undefined> {
  const r = await pool.query<{ id: string }>("SELECT id FROM users WHERE email = $1", [email]);
  const id = r.rows[0]?.id;
  if (id && !userIds.includes(id)) userIds.push(id);
  return id;
}

async function nativeCodeKeys(): Promise<string[]> {
  return (await store.keys("native-login:code:*")).sort();
}

/** The only hosts a direct sign-in may call: the three providers' own endpoints, never a broker. */
const PROVIDER_HOSTS = /(^|\.)(googleapis\.com|google\.com|linkedin\.com|facebook\.com)$/;

function expectNoMarketplaceCall(): void {
  for (const url of fetched) {
    expect(new URL(url).hostname).toMatch(PROVIDER_HOSTS);
  }
}

function loginRedirectParams(res: Response): URLSearchParams {
  const location = new URL(res.headers.get("location") ?? "about:blank");
  expect(location.origin + location.pathname).toBe(`${APP_ORIGIN}/login`);
  return location.searchParams;
}

describe.skipIf(!available)("direct social login routes (real DB)", () => {
  test("start: 302 to the provider, a __Host- state cookie equal to the state, and a stored hostile-safe return path", async () => {
    nextIdentity = { sub: "unused" };
    const { res, location, state, cookie } = await start("google", "//evil.example/steal");
    expect(res.status).toBe(302);
    expect(location.origin + location.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(location.searchParams.get("redirect_uri")).toBe(`${APP_ORIGIN}/api/auth/google/callback`);
    expect(cookie).toBe(`__Host-somic_oauth_state_google=${state}`);
    expect(res.headers.get("set-cookie")).toContain("HttpOnly");
    const record = JSON.parse((await store.get(`google:oauth:state:${state}`)) ?? "{}");
    expect(record.returnTo).toBe("/");
    expect(typeof record.verifier).toBe("string");
  });

  test("Google: a new person gets a verified, passwordless account, a google identity, a session and their page", async () => {
    const email = uniqueEmail();
    const sub = `g-${crypto.randomUUID()}`;
    const res = await signIn("google", { sub, email, name: "Ada Lovelace" }, "/recents?tab=mine");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${APP_ORIGIN}/recents?tab=mine`);
    expect(res.headers.get("set-cookie")).toContain("__Host-somic_session=");
    const userId = await userIdByEmail(email);
    expect(userId).toBeTruthy();
    const user = await pool.query("SELECT email_verified, password_hash FROM users WHERE id = $1", [userId]);
    expect(user.rows[0]).toEqual({ email_verified: true, password_hash: null });
    expect(await identityOwner("google", sub)).toBe(userId);
    const signIns = await pool.query("SELECT method FROM user_sign_ins WHERE user_id = $1", [userId]);
    expect(signIns.rows.map((r) => r.method)).toEqual(["google"]);
    expectNoMarketplaceCall();
  });

  test("Google: an identity the Marketplace broker wrote signs in to the same account (Google's sub is global)", async () => {
    const email = uniqueEmail();
    const sub = `g-${crypto.randomUUID()}`;
    const userId = await seedUser({ email });
    await seedIdentity(userId, "google", sub, email);
    const res = await signIn("google", { sub, email });
    expect(res.headers.get("location")).toBe(`${APP_ORIGIN}/recents`);
    const identities = await pool.query("SELECT count(*)::int AS n FROM user_oauth_identities WHERE user_id = $1", [
      userId,
    ]);
    expect(identities.rows[0]?.n).toBe(1);
    expectNoMarketplaceCall();
  });

  test("LinkedIn: a new app-scoped subject reaches the existing verified account through its verified email", async () => {
    const email = uniqueEmail();
    const userId = await seedUser({ email });
    await seedIdentity(userId, "linkedin", `broker-app-${crypto.randomUUID()}`, email);
    const sub = `li-${crypto.randomUUID()}`;
    const res = await signIn("linkedin", { sub, email });
    expect(res.headers.get("location")).toBe(`${APP_ORIGIN}/recents`);
    expect(await identityOwner("linkedin", sub)).toBe(userId);
    expectNoMarketplaceCall();
  });

  test("LinkedIn: an unverified email claim neither links nor creates", async () => {
    const email = uniqueEmail();
    const userId = await seedUser({ email });
    const sub = `li-${crypto.randomUUID()}`;
    const res = await signIn("linkedin", { sub, email, emailVerified: "false" });
    expect(loginRedirectParams(res).get("linkedin")).toBe("link_password_required");
    expect(await identityOwner("linkedin", sub)).toBeUndefined();

    const fresh = uniqueEmail();
    const refused = await signIn("linkedin", {
      sub: `li-${crypto.randomUUID()}`,
      email: fresh,
      emailVerified: "false",
    });
    expect(loginRedirectParams(refused).get("linkedin")).toBe("email_unverified");
    expect(await userIdByEmail(fresh)).toBeUndefined();
    void userId;
  });

  test("Facebook: the Graph email never creates an account or links into one", async () => {
    const fresh = uniqueEmail();
    const created = await signIn("facebook", { sub: "100000000000001", email: fresh, name: "Ada" });
    expect(loginRedirectParams(created).get("facebook")).toBe("email_unverified");
    expect(created.headers.get("set-cookie") ?? "").not.toContain("somic_email_confirm");
    expect(await store.get(emailConfirmationEmailKey(fresh))).toBeNull();
    expect(await userIdByEmail(fresh)).toBeUndefined();

    const email = uniqueEmail();
    await seedUser({ email });
    const linked = await signIn("facebook", { sub: "100000000000002", email });
    expect(loginRedirectParams(linked).get("facebook")).toBe("link_password_required");
    expect(linked.headers.get("set-cookie") ?? "").not.toContain("somic_email_confirm");
    expect(await store.get(emailConfirmationEmailKey(email))).toBeNull();
    expect(await identityOwner("facebook", "100000000000002")).toBeUndefined();
    expectNoMarketplaceCall();
  });

  test("Facebook: a sender failure deletes the pending record and preserves today's refusal without a binding cookie", async () => {
    const failingHandlers = createAuthHandlers(pool, store, {
      openAiAdsConfig: null,
      emailSender: () => ({
        send: async () => {
          throw new TypeError("synthetic delivery failure");
        },
      }),
    });
    const email = uniqueEmail();
    nextIdentity = { sub: "100000000000003", email, name: "Untrusted name" };
    const begun = await start("facebook");
    const response = await failingHandlers.handleDirectOAuthCallback(
      new Request(`${APP_ORIGIN}/api/auth/facebook/callback?code=auth-code&state=${begun.state}`, {
        headers: { cookie: begun.cookie },
      }),
    );
    expect(loginRedirectParams(response).get("facebook")).toBe("email_unverified");
    expect(response.headers.get("set-cookie") ?? "").not.toContain("somic_email_confirm");
    expect(await store.get(emailConfirmationEmailKey(email))).toBeNull();
  });

  test("Facebook: a new person and an existing verified account both receive one browser-bound confirmation", async () => {
    const sent: Array<{ to: string; subject: string; text: string }> = [];
    const mailHandlers = createAuthHandlers(pool, store, {
      openAiAdsConfig: null,
      emailSender: () => ({
        send: async (message) => {
          sent.push(message);
        },
      }),
    });
    const attempt = async (sub: string, email: string) => {
      nextIdentity = { sub, email, name: "Ada" };
      const begun = await start("facebook", "/projects");
      return mailHandlers.handleDirectOAuthCallback(
        new Request(`${APP_ORIGIN}/api/auth/facebook/callback?code=auth-code&state=${begun.state}`, {
          headers: { cookie: begun.cookie },
        }),
      );
    };

    const fresh = uniqueEmail();
    const created = await attempt("100000000000011", fresh);
    expect(loginRedirectParams(created).get("facebook")).toBe("check_email");
    expect(created.headers.get("set-cookie")).toContain("__Host-somic_email_confirm=");
    expect(sent[0]).toMatchObject({
      to: fresh,
      subject: "Confirm your email to sign in with Facebook",
    });
    expect(sent[0]?.text).toContain(`${APP_ORIGIN}/confirm-email#token=`);
    // The bearer rides in the fragment, never in a query a server or edge could log.
    expect(sent[0]?.text).not.toContain("/confirm-email?token=");

    const existing = uniqueEmail();
    const existingUserId = await seedUser({ email: existing });
    const linked = await attempt("100000000000012", existing);
    expect(loginRedirectParams(linked).get("facebook")).toBe("check_email");
    expect(sent).toHaveLength(2);
    const token = sent[1]?.text.match(/token=([A-Za-z0-9_-]+)/)?.[1] ?? "";
    const cookie = (linked.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const confirmed = await mailHandlers.handleEmailConfirm(
      new Request(`${APP_ORIGIN}/api/auth/email-confirm`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ token }),
      }),
    );
    expect(confirmed.status).toBe(200);
    expect(await identityOwner("facebook", "100000000000012")).toBe(existingUserId);
  });

  test("Facebook: cooldown returns the same notice and binding without sending another email", async () => {
    const sent: unknown[] = [];
    const mailHandlers = createAuthHandlers(pool, store, {
      openAiAdsConfig: null,
      emailSender: () => ({
        send: async (message) => {
          sent.push(message);
        },
      }),
    });
    const email = uniqueEmail();
    const run = async () => {
      nextIdentity = { sub: "100000000000021", email, name: "Ada" };
      const begun = await start("facebook");
      return mailHandlers.handleDirectOAuthCallback(
        new Request(`${APP_ORIGIN}/api/auth/facebook/callback?code=auth-code&state=${begun.state}`, {
          headers: { cookie: begun.cookie },
        }),
      );
    };
    expect(loginRedirectParams(await run()).get("facebook")).toBe("check_email");
    const repeated = await run();
    expect(loginRedirectParams(repeated).get("facebook")).toBe("check_email");
    expect(repeated.headers.get("set-cookie") ?? "").not.toContain("somic_email_confirm");
    expect(sent).toHaveLength(1);
  });

  test("Facebook: a second sub cannot acquire the first sub's token binding during cooldown", async () => {
    let token = "";
    const sent: unknown[] = [];
    const mailHandlers = createAuthHandlers(pool, store, {
      openAiAdsConfig: null,
      emailSender: () => ({
        send: async (message) => {
          sent.push(message);
          token = message.text.match(/token=([A-Za-z0-9_-]+)/)?.[1] ?? "";
        },
      }),
    });
    const email = uniqueEmail();
    const attempt = async (sub: string) => {
      nextIdentity = { sub, email, name: "Ada" };
      const begun = await start("facebook");
      return mailHandlers.handleDirectOAuthCallback(
        new Request(`${APP_ORIGIN}/api/auth/facebook/callback?code=auth-code&state=${begun.state}`, {
          headers: { cookie: begun.cookie },
        }),
      );
    };

    const planted = await attempt("100000000000022");
    const tokenHash = sha256Hex(token);
    const recordKey = emailConfirmationKey(tokenHash);
    const plantedRaw = await store.get(recordKey);
    const victim = await attempt("100000000000023");
    expect(loginRedirectParams(victim).get("facebook")).toBe("check_email");
    expect(victim.headers.get("set-cookie") ?? "").not.toContain("somic_email_confirm");
    expect(sent).toHaveLength(1);
    expect(await store.get(recordKey)).toBe(plantedRaw);

    const victimClick = await mailHandlers.handleEmailConfirm(
      new Request(`${APP_ORIGIN}/api/auth/email-confirm`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      }),
    );
    expect(victimClick.status).toBe(409);
    expect(await victimClick.json()).toEqual({ error: "other_browser" });
    expect(await store.get(recordKey)).toBe(plantedRaw);
    expect(planted.headers.get("set-cookie")).toContain("__Host-somic_email_confirm=");
  });

  test("Facebook: confirmation creates and signs in the account; wrong browser does not consume it and replay expires", async () => {
    let link = "";
    const mailHandlers = createAuthHandlers(pool, store, {
      openAiAdsConfig: null,
      emailSender: () => ({
        send: async (message) => {
          link = message.text.match(/https:\/\/studio\.test\/confirm-email#token=[A-Za-z0-9_-]+/)?.[0] ?? "";
        },
      }),
    });
    const email = uniqueEmail();
    const sub = "100000000000031";
    nextIdentity = { sub, email, name: "Ada" };
    const begun = await start("facebook", "/projects");
    const callbackResponse = await mailHandlers.handleDirectOAuthCallback(
      new Request(`${APP_ORIGIN}/api/auth/facebook/callback?code=auth-code&state=${begun.state}`, {
        headers: { cookie: begun.cookie },
      }),
    );
    const token = new URLSearchParams(new URL(link).hash.slice(1)).get("token") ?? "";
    const bindingCookie = (callbackResponse.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const post = (cookie: string) =>
      mailHandlers.handleEmailConfirm(
        new Request(`${APP_ORIGIN}/api/auth/email-confirm`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ token }),
        }),
      );

    for (const cookie of ["", "__Host-somic_email_confirm=wrong"]) {
      const wrong = await post(cookie);
      expect(wrong.status).toBe(409);
      expect(await wrong.json()).toEqual({ error: "other_browser" });
    }
    const success = await post(bindingCookie);
    expect(success.status).toBe(200);
    const body = await success.json();
    expect(body.redirect_to).toBe("/projects");
    expect(body.token).toBeString();
    expect(success.headers.get("set-cookie")).toContain("__Host-somic_email_confirm=; HttpOnly; Secure");
    const userId = await userIdByEmail(email);
    expect(await identityOwner("facebook", sub)).toBe(userId);
    expect((await post(bindingCookie)).status).toBe(410);

    const next = await signIn("facebook", { sub, email });
    expect(next.headers.get("location")).toBe(`${APP_ORIGIN}/recents`);
  });

  test("Facebook: an expired confirmation is refused without creating an account", async () => {
    let token = "";
    const mailHandlers = createAuthHandlers(pool, store, {
      openAiAdsConfig: null,
      emailSender: () => ({
        send: async (message) => {
          token = message.text.match(/token=([A-Za-z0-9_-]+)/)?.[1] ?? "";
        },
      }),
    });
    const email = uniqueEmail();
    nextIdentity = { sub: "100000000000032", email, name: "Ada" };
    const begun = await start("facebook");
    const callbackResponse = await mailHandlers.handleDirectOAuthCallback(
      new Request(`${APP_ORIGIN}/api/auth/facebook/callback?code=auth-code&state=${begun.state}`, {
        headers: { cookie: begun.cookie },
      }),
    );
    await store.del(emailConfirmationKey(sha256Hex(token)));
    const expired = await mailHandlers.handleEmailConfirm(
      new Request(`${APP_ORIGIN}/api/auth/email-confirm`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: (callbackResponse.headers.get("set-cookie") ?? "").split(";")[0] ?? "",
        },
        body: JSON.stringify({ token }),
      }),
    );
    expect(expired.status).toBe(410);
    expect(await expired.json()).toEqual({ error: "expired" });
    expect(await userIdByEmail(email)).toBeUndefined();
  });

  test("Facebook: native mailbox confirmation exits with check_email and the binding cookie", async () => {
    const mailHandlers = createAuthHandlers(pool, store, {
      openAiAdsConfig: null,
      emailSender: () => ({ send: async () => undefined }),
    });
    nextIdentity = { sub: "100000000000041", email: uniqueEmail(), name: "Ada" };
    const challenge = createHash("sha256").update("v".repeat(43)).digest("base64url");
    const begun = await start("facebook", "/", challenge);
    const res = await mailHandlers.handleDirectOAuthCallback(
      new Request(`${APP_ORIGIN}/api/auth/facebook/callback?code=auth-code&state=${begun.state}`, {
        headers: { cookie: begun.cookie },
      }),
    );
    expect(res.headers.get("location")).toBe(`${APP_ORIGIN}/api/auth/native/callback?error=check_email`);
    expect(res.headers.get("set-cookie")).toContain("__Host-somic_email_confirm=");
  });

  test("Facebook: confirmation keeps unverified and disabled existing accounts closed", async () => {
    for (const account of [
      { emailVerified: false, disabled: false, expected: "link_password_required" },
      { emailVerified: true, disabled: true, expected: "account_disabled" },
    ]) {
      let token = "";
      const mailHandlers = createAuthHandlers(pool, store, {
        openAiAdsConfig: null,
        emailSender: () => ({
          send: async (message) => {
            token = message.text.match(/token=([A-Za-z0-9_-]+)/)?.[1] ?? "";
          },
        }),
      });
      const email = uniqueEmail();
      await seedUser({ email, emailVerified: account.emailVerified, disabled: account.disabled });
      const sub = account.disabled ? "100000000000052" : "100000000000051";
      nextIdentity = { sub, email, name: "Ada" };
      const begun = await start("facebook");
      const callbackResponse = await mailHandlers.handleDirectOAuthCallback(
        new Request(`${APP_ORIGIN}/api/auth/facebook/callback?code=auth-code&state=${begun.state}`, {
          headers: { cookie: begun.cookie },
        }),
      );
      const cookie = (callbackResponse.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const confirmed = await mailHandlers.handleEmailConfirm(
        new Request(`${APP_ORIGIN}/api/auth/email-confirm`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ token }),
        }),
      );
      expect(await confirmed.json()).toEqual({ error: account.expected });
      expect(await identityOwner("facebook", sub)).toBeUndefined();
    }
  });

  test("Facebook: a pending access claim returns JSON verify_access from confirmation", async () => {
    let token = "";
    const mailHandlers = createAuthHandlers(pool, store, {
      openAiAdsConfig: null,
      emailSender: () => ({
        send: async (message) => {
          token = message.text.match(/token=([A-Za-z0-9_-]+)/)?.[1] ?? "";
        },
      }),
    });
    const email = uniqueEmail();
    const sub = "100000000000053";
    nextIdentity = { sub, email, name: "Ada" };
    const begun = await start("facebook");
    const callbackResponse = await mailHandlers.handleDirectOAuthCallback(
      new Request(`${APP_ORIGIN}/api/auth/facebook/callback?code=auth-code&state=${begun.state}`, {
        headers: { cookie: begun.cookie },
      }),
    );
    // Between delivery and click, a concurrent trusted path can attach the subject to
    // another account. Its pending claim must be a JSON refusal, never a route redirect.
    const userId = await seedUser({ email: uniqueEmail() });
    await seedIdentity(userId, "facebook", sub, email);
    await pool.query("UPDATE users SET security_claim_pending_at = NOW() WHERE id = $1", [userId]);
    const confirmed = await mailHandlers.handleEmailConfirm(
      new Request(`${APP_ORIGIN}/api/auth/email-confirm`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: (callbackResponse.headers.get("set-cookie") ?? "").split(";")[0] ?? "",
        },
        body: JSON.stringify({ token }),
      }),
    );
    expect(confirmed.status).toBe(409);
    expect(confirmed.headers.get("location")).toBeNull();
    expect(await confirmed.json()).toEqual({ error: "verify_access" });
    expect(await identityOwner("facebook", sub)).toBe(userId);
  });

  test("Facebook: confirmation does not link an account owned by a Marketplace migration", async () => {
    let token = "";
    const mailHandlers = createAuthHandlers(pool, store, {
      openAiAdsConfig: null,
      emailSender: () => ({
        send: async (message) => {
          token = message.text.match(/token=([A-Za-z0-9_-]+)/)?.[1] ?? "";
        },
      }),
    });
    const email = uniqueEmail();
    const userId = await seedUser({ email });
    const team = await pool.query<{ id: string }>(
      "INSERT INTO teams (name, slug) VALUES ('Marketplace', $1) RETURNING id",
      [`facebook-confirm-${userId}`],
    );
    const teamId = team.rows[0]?.id as string;
    marketplaceTeamIds.push(teamId);
    const connection = await pool.query<{ id: string }>(
      `INSERT INTO marketplace_connections (team_id, marketplace_company_id, connected_by)
       VALUES ($1, $2::bigint, $3) RETURNING id`,
      [teamId, 4921, userId],
    );
    const connectionId = connection.rows[0]?.id as string;
    marketplaceConnectionIds.push(connectionId);
    await pool.query(
      `INSERT INTO marketplace_identities (user_id, marketplace_user_id, connection_id, link_source)
       VALUES ($1, $2::bigint, $3, 'migration')`,
      [userId, 100000000000061, connectionId],
    );

    const sub = "100000000000062";
    nextIdentity = { sub, email, name: "Ada" };
    const begun = await start("facebook");
    const callbackResponse = await mailHandlers.handleDirectOAuthCallback(
      new Request(`${APP_ORIGIN}/api/auth/facebook/callback?code=auth-code&state=${begun.state}`, {
        headers: { cookie: begun.cookie },
      }),
    );
    const confirmed = await mailHandlers.handleEmailConfirm(
      new Request(`${APP_ORIGIN}/api/auth/email-confirm`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: (callbackResponse.headers.get("set-cookie") ?? "").split(";")[0] ?? "",
        },
        body: JSON.stringify({ token }),
      }),
    );
    expect(confirmed.status).toBe(409);
    expect(await confirmed.json()).toEqual({ error: "email_not_linked" });
    expect(await identityOwner("facebook", sub)).toBeUndefined();
  });

  test("email confirmation is inert in invite-only mode and rejects malformed tokens before Redis", async () => {
    const inviteOnly = createAuthHandlers(pool, store, {
      openAiAdsConfig: null,
      internalAdmissionMode: "invite-only",
    });
    const req = (token: string) =>
      new Request(`${APP_ORIGIN}/api/auth/email-confirm`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
    expect((await inviteOnly.handleEmailConfirm(req("x".repeat(43)))).status).toBe(404);
    const keysBefore = await store.keys("oauth:email-confirm*");
    const malformed = await handlers.handleEmailConfirm(req("not-a-token"));
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: "invalid_request" });
    expect(await store.keys("oauth:email-confirm*")).toEqual(keysBefore);
  });

  test("email confirmation rejects a cross-site POST before the token can be consumed", async () => {
    const response = rejectCrossSiteCookieWrite(
      new Request(`${APP_ORIGIN}/auth/email-confirm`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: JSON.stringify({ token: "x".repeat(43) }),
      }),
    );
    expect(response?.status).toBe(403);
  });

  test("Facebook: an identity already linked to a verified account signs in", async () => {
    const email = uniqueEmail();
    const userId = await seedUser({ email });
    const sub = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    await seedIdentity(userId, "facebook", sub, email);
    const res = await signIn("facebook", { sub, email });
    expect(res.headers.get("location")).toBe(`${APP_ORIGIN}/recents`);
    expect(res.headers.get("set-cookie")).toContain("__Host-somic_session=");
  });

  test("a disabled account behind the identity is refused", async () => {
    const email = uniqueEmail();
    const sub = `g-${crypto.randomUUID()}`;
    const userId = await seedUser({ email, disabled: true });
    await seedIdentity(userId, "google", sub, email);
    const res = await signIn("google", { sub, email });
    const params = loginRedirectParams(res);
    expect(params.get("google")).toBe("failed");
    expect(params.get("reason")).toBe("account_disabled");
  });

  test("a cancelled consent lands on /login as `cancelled`, without echoing the provider's error", async () => {
    const begun = await start("linkedin");
    const res = await callback("linkedin", `error=user_cancelled_login&state=${begun.state}`, begun.cookie);
    const params = loginRedirectParams(res);
    expect(params.get("linkedin")).toBe("failed");
    expect(params.get("reason")).toBe("cancelled");
  });

  test("a native start uses an n. state and stores its app-held PKCE challenge", async () => {
    const verifier = "v".repeat(43);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const begun = await start("google", "/recents", challenge);
    expect(begun.state).toStartWith("n.");
    const record = JSON.parse((await store.get(`google:oauth:state:${begun.state}`)) ?? "null");
    expect(record).toMatchObject({ returnTo: "/recents", codeChallenge: challenge });
  });

  test("native start failures leave through the fixed callback", async () => {
    delete process.env.FACEBOOK_OAUTH_CLIENT_SECRET;
    const challenge = createHash("sha256").update("v".repeat(43)).digest("base64url");
    const unavailable = await handlers.handleDirectOAuthStart(
      new Request(`${APP_ORIGIN}/api/auth/facebook/start?code_challenge=${challenge}`),
    );
    expect(unavailable.headers.get("location")).toBe(
      `${APP_ORIGIN}/api/auth/native/callback?error=provider_not_configured`,
    );
    const malformed = await handlers.handleDirectOAuthStart(
      new Request(`${APP_ORIGIN}/api/auth/google/start?code_challenge=short`),
    );
    expect(malformed.headers.get("location")).toBe(`${APP_ORIGIN}/api/auth/native/callback?error=missing_params`);
  });

  test("a cancelled native callback exits without a session cookie or handoff code", async () => {
    const keysBefore = await nativeCodeKeys();
    const challenge = createHash("sha256").update("v".repeat(43)).digest("base64url");
    const begun = await start("google", "/", challenge);
    const cancelled = await callback("google", `error=access_denied&state=${begun.state}`, begun.cookie);
    expect(cancelled.headers.get("location")).toBe(`${APP_ORIGIN}/api/auth/native/callback?error=cancelled`);
    expect(cancelled.headers.get("set-cookie")).toBeNull();
    expect(await nativeCodeKeys()).toEqual(keysBefore);
  });

  test("a successful native callback mints a one-time code without setting a session cookie", async () => {
    const email = uniqueEmail();
    const sub = `g-${crypto.randomUUID()}`;
    const userId = await seedUser({ email });
    await seedIdentity(userId, "google", sub, email);
    nextIdentity = { sub, email };
    const challenge = createHash("sha256").update("v".repeat(43)).digest("base64url");
    const begun = await start("google", "/recents", challenge);
    const res = await callback("google", `code=auth-code&state=${begun.state}`, begun.cookie);
    expect(res.headers.get("set-cookie")).toBeNull();
    const location = new URL(res.headers.get("location") ?? "about:blank");
    expect(location.pathname).toBe("/api/auth/native/callback");
    const code = location.searchParams.get("code") ?? "";
    expect(code).toHaveLength(43);
    expect(await store.get(nativeLoginCodeKey(code))).not.toBeNull();
    await store.del(nativeLoginCodeKey(code));
  });

  test("native state-cookie mismatches and expired state exit through the native callback without minting a code", async () => {
    const keysBefore = await nativeCodeKeys();
    const challenge = createHash("sha256").update("v".repeat(43)).digest("base64url");
    for (const cookie of ["", "__Host-somic_oauth_state_google=wrong-state"]) {
      const begun = await start("google", "/", challenge);
      const response = await callback("google", `code=auth-code&state=${begun.state}`, cookie);
      expect(response.headers.get("location")).toBe(`${APP_ORIGIN}/api/auth/native/callback?error=state_mismatch`);
      expect(await nativeCodeKeys()).toEqual(keysBefore);
    }

    const expired = await start("google", "/", challenge);
    await store.getdel(oauthStateKey("google", expired.state));
    const response = await callback("google", `code=auth-code&state=${expired.state}`, expired.cookie);
    expect(response.headers.get("location")).toBe(`${APP_ORIGIN}/api/auth/native/callback?error=state_expired`);
    expect(await nativeCodeKeys()).toEqual(keysBefore);
  });

  test("a disabled account exits the native callback without minting a code", async () => {
    const keysBefore = await nativeCodeKeys();
    const email = uniqueEmail();
    const sub = `g-${crypto.randomUUID()}`;
    const userId = await seedUser({ email, disabled: true });
    await seedIdentity(userId, "google", sub, email);
    nextIdentity = { sub, email };
    const challenge = createHash("sha256").update("v".repeat(43)).digest("base64url");
    const begun = await start("google", "/", challenge);
    const res = await callback("google", `code=auth-code&state=${begun.state}`, begun.cookie);
    expect(res.headers.get("location")).toBe(`${APP_ORIGIN}/api/auth/native/callback?error=account_disabled`);
    expect(await nativeCodeKeys()).toEqual(keysBefore);
  });

  test("a pending access claim exits the native callback without minting a code", async () => {
    const keysBefore = await nativeCodeKeys();
    const email = uniqueEmail();
    const sub = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const userId = await seedUser({ email });
    await seedIdentity(userId, "facebook", sub, email);
    await pool.query("UPDATE users SET security_claim_pending_at = NOW() WHERE id = $1", [userId]);
    nextIdentity = { sub, email };
    const challenge = createHash("sha256").update("v".repeat(43)).digest("base64url");
    const begun = await start("facebook", "/", challenge);
    const res = await callback("facebook", `code=auth-code&state=${begun.state}`, begun.cookie);
    expect(res.headers.get("location")).toBe(`${APP_ORIGIN}/api/auth/native/callback?error=verify_access`);
    expect(await nativeCodeKeys()).toEqual(keysBefore);
  });

  test("a callback without the browser's state cookie, or replayed, is refused before any exchange", async () => {
    nextIdentity = { sub: `g-${crypto.randomUUID()}`, email: uniqueEmail() };
    const begun = await start("google");
    const noCookie = await callback("google", `code=auth-code&state=${begun.state}`, "");
    expect(loginRedirectParams(noCookie).get("reason")).toBe("state_mismatch");
    expect(fetched).toHaveLength(0);

    const first = await callback("google", `code=auth-code&state=${begun.state}`, begun.cookie);
    expect(first.headers.get("location")).toBe(`${APP_ORIGIN}/recents`);
    await userIdByEmail(nextIdentity.email ?? "");
    const replay = await callback("google", `code=auth-code&state=${begun.state}`, begun.cookie);
    expect(loginRedirectParams(replay).get("reason")).toBe("state_expired");
  });

  test("an unconfigured provider is inert (404) on both routes; the others stay on", async () => {
    delete process.env.FACEBOOK_OAUTH_CLIENT_SECRET;
    const startRes = await handlers.handleDirectOAuthStart(new Request(`${APP_ORIGIN}/api/auth/facebook/start`));
    expect(startRes.status).toBe(404);
    const callbackRes = await callback("facebook", "code=c&state=s", "");
    expect(callbackRes.status).toBe(404);
    expect((await start("google")).res.status).toBe(302);
  });

  test("a fresh Studio still waiting for its owner never gets its first account from a direct sign-in", async () => {
    let required = true;
    const freshStudio = createAuthHandlers(pool, store, {
      openAiAdsConfig: null,
      installState: {
        isRequired: async () => required,
        verifySetupCode: async () => false,
        markInstalled: async () => {},
      },
    });
    const email = uniqueEmail();
    nextIdentity = { sub: `g-${crypto.randomUUID()}`, email, name: "Not The Owner" };
    const signInToFreshStudio = async () => {
      const begun = await start("google");
      return freshStudio.handleDirectOAuthCallback(
        new Request(`${APP_ORIGIN}/api/auth/google/callback?code=auth-code&state=${begun.state}`, {
          headers: { cookie: begun.cookie },
        }),
      );
    };

    const refused = await signInToFreshStudio();
    expect(loginRedirectParams(refused).get("reason")).toBe("invite_required");
    expect(refused.headers.get("set-cookie") ?? "").not.toContain("__Host-somic_session=");
    expect(await userIdByEmail(email)).toBeUndefined();

    // Once the owner has installed, the same person signs up as usual.
    required = false;
    const after = await signInToFreshStudio();
    expect(after.headers.get("set-cookie")).toContain("__Host-somic_session=");
    expect(await userIdByEmail(email)).toBeTruthy();
  });

  test("invite-only admission turns every direct route off", async () => {
    const inviteOnly = createAuthHandlers(pool, store, {
      openAiAdsConfig: null,
      internalAdmissionMode: "invite-only",
    });
    const res = await inviteOnly.handleDirectOAuthStart(new Request(`${APP_ORIGIN}/api/auth/google/start`));
    expect(res.status).toBe(404);
  });
});
