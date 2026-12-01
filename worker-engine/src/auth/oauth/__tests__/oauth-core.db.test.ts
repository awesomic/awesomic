/**
 * Provider-neutral OAuth login ladder (`resolveOAuthCallback`) — behavior tests
 * against a REAL Postgres, driven through a synthetic fake adapter. This is the
 * proof that the account-resolution ladder is genuinely provider-agnostic: the
 * same decisions must hold for any `OAuthAdapter`, so every provider adapter
 * inherits them without re-review.
 *
 * What is faked, and only these — everything else is the real ladder + real DB:
 *   - the adapter (`provider = "testprov"`): an in-memory `exchangeCode` /
 *     `readProfile` / `deriveUserName`, so no network and no token decode is
 *     involved.
 *   - the Redis single-use state store (`OAuthStateStore`), an in-memory map.
 *   - the session issuer, a spy, so we can assert exactly which user was logged
 *     in and where they land without pulling in the real `issueSessionResponse`.
 *
 * Every assertion is an observable outcome — the redirect the browser gets, which
 * user was logged in, and the actual rows in `users`/`user_oauth_identities` —
 * never an SQL substring or a query call-count.
 *
 * Scope: one test per core behavior — the pre-account guards (CSRF-state mismatch,
 * single-use `state_expired`, `invalid_state`, no-email) and the account-resolution
 * ladder (identity match, identity-disabled refuse, verified-email LINK, Policy B
 * on an unverified email, disabled-account refuse at the email step, fresh create,
 * create-race re-ladder). A provider adapter that consumes this core inherits every
 * one of these without re-review.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable, teardownPool } from "@/__tests__/setup.ts";
import {
  type OAuthAdapter,
  type OAuthProfile,
  type OAuthStateRecord,
  type OAuthStateStore,
  oauthStateKey,
  resolveOAuthCallback,
} from "@/auth/oauth/oauth-core.ts";
import type { PgPool } from "@/db/pool.ts";

const available = await isDbReachable();

const PROVIDER = "testprov";
const APP_ORIGIN = "https://app.test";
/** The fake provider's config is opaque to the ladder — a marker is enough. */
interface FakeConfig {
  clientId: string;
}
const CONFIG: FakeConfig = { clientId: "testprov-client" };
/**
 * The fake token carries the verified profile the ladder should see. A real
 * adapter earns this from a network exchange + token decode; here we hand it over
 * directly so the test drives the ladder, not the provider plumbing.
 */
interface FakeToken {
  profile: OAuthProfile;
}

/**
 * Build a fake adapter. `profile` is what a successful exchange yields;
 * `failExchange` simulates a provider exchange failure (token_exchange). The
 * derive-name rule mirrors a real adapter so the fresh-create path exercises it.
 */
function makeAdapter(
  opts: { profile?: OAuthProfile; failExchange?: boolean } = {},
  provider = PROVIDER,
): OAuthAdapter<FakeConfig, FakeToken> {
  return {
    provider,
    async exchangeCode() {
      if (opts.failExchange || !opts.profile) return null;
      return { profile: opts.profile };
    },
    readProfile(token) {
      return token.profile ?? null;
    },
    deriveUserName(profile, email) {
      return profile.name?.trim() || profile.givenName?.trim() || email.split("@")[0] || "there";
    },
  };
}

let pool: PgPool;
const userIds: string[] = [];

/** In-memory single-use state store implementing the Redis seam. */
function makeStateStore(): OAuthStateStore & { has(key: string): boolean } {
  const map = new Map<string, string>();
  return {
    async set(key, value) {
      map.set(key, value);
    },
    async getdel(key) {
      const v = map.get(key) ?? null;
      map.delete(key);
      return v;
    },
    has: (key) => map.has(key),
  };
}

function makeProfile(overrides: Partial<OAuthProfile> = {}): OAuthProfile {
  return {
    sub: `sub-${crypto.randomUUID()}`,
    email: `${crypto.randomUUID()}@example.com`,
    emailVerified: true,
    name: "Ada Lovelace",
    ...overrides,
  };
}

if (available) pool = await getTestPool();
afterAll(async () => {
  if (!available) return;
  await pool.query("DELETE FROM sessions WHERE user_id = ANY($1::uuid[])", [userIds]);
  await pool.query("DELETE FROM memberships WHERE user_id = ANY($1::uuid[])", [userIds]);
  await pool.query("DELETE FROM teams WHERE slug = ANY($1::text[])", [userIds.map((id) => `personal-${id}`)]);
  // user_oauth_identities cascades on user delete.
  await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [userIds]);
  await teardownPool();
});

async function seedUser(opts: {
  email: string;
  passwordHash?: string | null;
  emailVerified?: boolean;
  disabled?: boolean;
}): Promise<string> {
  const id = crypto.randomUUID();
  userIds.push(id);
  await pool.query(
    `INSERT INTO users (id, email, password_hash, name, email_verified, disabled)
     VALUES ($1::uuid, $2, $3, 'Existing User', $4, $5)`,
    [
      id,
      opts.email.toLowerCase(),
      opts.passwordHash ?? "argon2-hash",
      opts.emailVerified ?? true,
      opts.disabled ?? false,
    ],
  );
  return id;
}

async function seedIdentity(userId: string, sub: string, email: string, provider = PROVIDER): Promise<void> {
  await pool.query(
    `INSERT INTO user_oauth_identities (user_id, provider, provider_user_id, email)
     VALUES ($1::uuid, $2, $3, $4)`,
    [userId, provider, sub, email.toLowerCase()],
  );
}

function issuerSpy() {
  const calls: { userId: string; redirectTo: string }[] = [];
  const issueSession = async (userId: string, redirectTo: string): Promise<Response> => {
    calls.push({ userId, redirectTo });
    return new Response(null, { status: 302, headers: { Location: redirectTo } });
  };
  return { calls, issueSession };
}

/**
 * Simulate the create-race so the ladder genuinely reaches step 6's re-read
 * branch (not step 5). Three rewrites layered on the real pool:
 *   - the step-5 email lookup (the FIRST `... FROM users WHERE email`) returns no
 *     row, so the ladder falls through to the create path instead of linking at
 *     step 5 — without this the seeded racing row would be found at step 5 and
 *     step 6 would never run;
 *   - the users INSERT (`INSERT INTO users ... RETURNING id`) returns no row, as
 *     `ON CONFLICT (email) DO NOTHING` does when a concurrent creator won;
 *   - every later query — including the step-6 re-read (the SECOND email lookup) —
 *     hits the real pool, so the re-read sees the row the racer committed (seeded
 *     up front). This is what drives `linkExistingAndLogin(racedUser)` at step 6,
 *     the branch a blind-link regression would break.
 * A genuine-seam fake for a race otherwise impossible to trigger deterministically
 * single-threaded — not a call-count or SQL-substring assertion.
 */
function poolWithCreateRace(): PgPool {
  let emailLookups = 0;
  return new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop !== "query") return Reflect.get(target, prop, receiver);
      return (text: unknown, params?: unknown[]) => {
        if (typeof text === "string") {
          if (text.includes("INSERT INTO users") && text.includes("RETURNING id")) {
            return Promise.resolve({ rows: [], rowCount: 0 });
          }
          if (text.includes("FROM users WHERE email")) {
            emailLookups += 1;
            // First lookup = step 5 (must miss to reach create); second = step-6 re-read.
            if (emailLookups === 1) return Promise.resolve({ rows: [], rowCount: 0 });
          }
        }
        return (target as PgPool).query(text as never, params as never);
      };
    },
  }) as PgPool;
}

/** Run the neutral ladder with a valid, browser-bound state seeded in the store. */
async function runCallback(opts: {
  store: OAuthStateStore;
  issueSession: (
    userId: string,
    redirectTo: string,
    accountCreated: boolean,
    stateRecord: OAuthStateRecord,
  ) => Promise<Response>;
  profile?: OAuthProfile;
  failExchange?: boolean;
  returnTo?: string;
  state?: string;
  cookieState?: string | null;
  pool?: PgPool;
  allowNewUsers?: boolean;
  /** The provider that signs in (the ladder is provider-agnostic; the name is the only difference). */
  provider?: string;
  /** Fire-and-forget notice that a session was issued, as the production wiring supplies it. */
  notifySignedIn?: (userId: string) => void;
  refusal?: (reason: string) => Response;
  stateRecord?: OAuthStateRecord;
}): Promise<Response> {
  const provider = opts.provider ?? PROVIDER;
  const state = opts.state ?? "state-abc";
  await opts.store.set(
    oauthStateKey(provider, state),
    JSON.stringify(opts.stateRecord ?? { verifier: "pkce-verifier", returnTo: opts.returnTo ?? "/" }),
    "EX",
    600,
  );
  return resolveOAuthCallback<FakeConfig, FakeToken>({
    adapter: makeAdapter({ profile: opts.profile, failExchange: opts.failExchange }, provider),
    pool: opts.pool ?? pool,
    redis: opts.store,
    config: CONFIG,
    code: "auth-code",
    state,
    cookieState: opts.cookieState === undefined ? state : opts.cookieState,
    appOrigin: APP_ORIGIN,
    issueSession: opts.issueSession,
    allowNewUsers: opts.allowNewUsers,
    notifySignedIn: opts.notifySignedIn,
    ...(opts.refusal ? { refusal: opts.refusal } : {}),
  });
}

function flag(res: Response, key: string): string | null {
  const loc = res.headers.get("location");
  return loc ? new URL(loc).searchParams.get(key) : null;
}

describe.skipIf(!available)("provider-neutral OAuth login ladder (real DB, fake adapter)", () => {
  test("identity match → logs in the same user at returnTo, no duplicate account", async () => {
    const store = makeStateStore();
    const { calls, issueSession } = issuerSpy();
    const email = `${crypto.randomUUID()}@example.com`;
    const sub = `sub-${crypto.randomUUID()}`;
    const userId = await seedUser({ email });
    await seedIdentity(userId, sub, email);

    const res = await runCallback({ store, issueSession, profile: makeProfile({ sub, email }), returnTo: "/projects" });

    expect(res.status).toBe(302);
    expect(calls).toEqual([{ userId, redirectTo: `${APP_ORIGIN}/projects` }]);
    const count = await pool.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM users WHERE email = $1", [email]);
    expect(count.rows[0]?.n).toBe("1");
  });

  test("issueSession receives the consumed state record", async () => {
    const store = makeStateStore();
    const email = `${crypto.randomUUID()}@example.com`;
    const sub = `sub-${crypto.randomUUID()}`;
    const userId = await seedUser({ email });
    await seedIdentity(userId, sub, email);
    let received: OAuthStateRecord | undefined;
    await runCallback({
      store,
      profile: makeProfile({ sub, email }),
      stateRecord: { verifier: "pkce-verifier", returnTo: "/projects" },
      issueSession: async (_id, redirectTo, _created, stateRecord) => {
        received = stateRecord;
        return Response.redirect(redirectTo, 302);
      },
    });
    expect(received).toEqual({ verifier: "pkce-verifier", returnTo: "/projects" });
  });

  test("identity match on a disabled account → refused account_disabled, no session", async () => {
    const store = makeStateStore();
    const { calls, issueSession } = issuerSpy();
    const email = `${crypto.randomUUID()}@example.com`;
    const sub = `sub-${crypto.randomUUID()}`;
    const userId = await seedUser({ email, disabled: true });
    await seedIdentity(userId, sub, email);

    const res = await runCallback({ store, issueSession, profile: makeProfile({ sub, email }) });

    expect(flag(res, PROVIDER)).toBe("failed");
    expect(flag(res, "reason")).toBe("account_disabled");
    expect(calls).toHaveLength(0);
  });

  test("native refusal replaces direct ladder refusals and preserves fixed reasons", async () => {
    const store = makeStateStore();
    const reasons: string[] = [];
    const res = await runCallback({
      store,
      state: "n.native-state",
      stateRecord: {
        verifier: "pkce-verifier",
        returnTo: "/",
        codeChallenge: "c".repeat(43),
      },
      issueSession: issuerSpy().issueSession,
      profile: makeProfile({ emailVerified: false }),
      refusal: (reason) => {
        reasons.push(reason);
        return Response.redirect(`${APP_ORIGIN}/api/auth/native/callback?error=${reason}`, 302);
      },
    });
    expect(res.headers.get("location")).toBe(`${APP_ORIGIN}/api/auth/native/callback?error=email_unverified`);
    expect(reasons).toEqual(["email_unverified"]);
  });

  test("native state and challenge must appear together before session issuance", async () => {
    const store = makeStateStore();
    const reasons: string[] = [];
    await runCallback({
      store,
      state: "n.native-state",
      issueSession: issuerSpy().issueSession,
      profile: makeProfile(),
      refusal: (reason) => {
        reasons.push(reason);
        return new Response(null, { status: 302 });
      },
    });
    expect(reasons).toEqual(["invalid_state"]);
  });

  test("verified-email collision → links the identity to the existing account, logs in", async () => {
    const store = makeStateStore();
    const { calls, issueSession } = issuerSpy();
    const email = `${crypto.randomUUID()}@example.com`;
    const sub = `sub-${crypto.randomUUID()}`;
    const userId = await seedUser({ email, passwordHash: "argon2-hash", emailVerified: true });

    const res = await runCallback({ store, issueSession, profile: makeProfile({ sub, email }) });

    expect(res.status).toBe(302);
    expect(calls).toEqual([{ userId, redirectTo: `${APP_ORIGIN}/` }]);
    const identity = await pool.query(
      "SELECT user_id FROM user_oauth_identities WHERE provider = $1 AND provider_user_id = $2",
      [PROVIDER, sub],
    );
    expect(identity.rows[0]?.user_id).toBe(userId);
  });

  test("link path issues for the identity's true owner after an ON CONFLICT no-op", async () => {
    // Simulate a racing first-login: the identity for (provider, sub) already
    // exists, and step 4 (identity match) is forced to miss so the ladder reaches
    // the link path. The INSERT hits ON CONFLICT DO NOTHING, and the read-back must
    // resolve the session to the identity's real owner rather than a stray
    // candidate — and must not duplicate the identity row.
    const store = makeStateStore();
    const { calls, issueSession } = issuerSpy();
    const email = `${crypto.randomUUID()}@example.com`;
    const sub = `sub-${crypto.randomUUID()}`;
    const userId = await seedUser({ email, emailVerified: true });
    await seedIdentity(userId, sub, email);
    const step4Miss = new Proxy(pool, {
      get(target, prop, receiver) {
        if (prop !== "query") return Reflect.get(target, prop, receiver);
        return (text: unknown, params?: unknown[]) => {
          if (typeof text === "string" && text.includes("u.disabled")) {
            return Promise.resolve({ rows: [], rowCount: 0 });
          }
          return (target as PgPool).query(text as never, params as never);
        };
      },
    }) as PgPool;

    const res = await runCallback({ store, issueSession, pool: step4Miss, profile: makeProfile({ sub, email }) });

    expect(res.status).toBe(302);
    expect(calls).toEqual([{ userId, redirectTo: `${APP_ORIGIN}/` }]); // the identity's owner
    const identity = await pool.query<{ n: string }>(
      "SELECT COUNT(*)::text AS n FROM user_oauth_identities WHERE provider = $1 AND provider_user_id = $2",
      [PROVIDER, sub],
    );
    expect(identity.rows[0]?.n).toBe("1"); // ON CONFLICT DO NOTHING left exactly one row
  });

  test("unverified-email collision → Policy B refusal, no link, no PII in URL", async () => {
    const store = makeStateStore();
    const { calls, issueSession } = issuerSpy();
    const email = `${crypto.randomUUID()}@example.com`;
    const sub = `sub-${crypto.randomUUID()}`;
    const userId = await seedUser({ email, passwordHash: "argon2-hash" });

    const res = await runCallback({ store, issueSession, profile: makeProfile({ sub, email, emailVerified: false }) });

    const loc = res.headers.get("location") ?? "";
    expect(flag(res, PROVIDER)).toBe("link_password_required");
    expect(loc).not.toContain(email); // no account takeover, and no email leaked into the URL
    expect(calls).toHaveLength(0);
    const identity = await pool.query("SELECT 1 FROM user_oauth_identities WHERE user_id = $1", [userId]);
    expect(identity.rows).toHaveLength(0);
  });

  test("verified profile colliding with an account whose own email is unverified → refused, never linked", async () => {
    // Pre-takeover: an account planted under someone's email (a password signup or a migrated
    // Marketplace row nobody verified). The real owner's verified provider identity must not be
    // linked into it, or they would land in the planter's account.
    const store = makeStateStore();
    const { calls, issueSession } = issuerSpy();
    const email = `${crypto.randomUUID()}@example.com`;
    const sub = `sub-${crypto.randomUUID()}`;
    await seedUser({ email, emailVerified: false });

    const res = await runCallback({ store, issueSession, profile: makeProfile({ sub, email }) });

    expect(flag(res, PROVIDER)).toBe("link_password_required");
    expect(calls).toHaveLength(0);
    const identity = await pool.query("SELECT 1 FROM user_oauth_identities WHERE provider_user_id = $1", [sub]);
    expect(identity.rows).toHaveLength(0);
  });

  test("disabled account with verified-email collision (no identity yet) → refused, never linked", async () => {
    // The disabled account has no provider identity, so the ladder reaches the
    // email-match link step. Dropping the `disabled` guard there would let a
    // disabled password-account holder log in via a verified social email — an
    // auth bypass. This proves the guard lives in the neutral ladder.
    const store = makeStateStore();
    const { calls, issueSession } = issuerSpy();
    const email = `${crypto.randomUUID()}@example.com`;
    const sub = `sub-${crypto.randomUUID()}`;
    await seedUser({ email, passwordHash: "argon2-hash", emailVerified: true, disabled: true });

    const res = await runCallback({ store, issueSession, profile: makeProfile({ sub, email }) });

    expect(flag(res, "reason")).toBe("account_disabled");
    expect(calls).toHaveLength(0);
    const identity = await pool.query("SELECT 1 FROM user_oauth_identities WHERE provider_user_id = $1", [sub]);
    expect(identity.rows).toHaveLength(0);
  });

  test("fresh verified profile → creates account + identity + personal team, logs in at returnTo", async () => {
    const store = makeStateStore();
    const { calls, issueSession } = issuerSpy();
    const profile = makeProfile();
    const email = profile.email as string;
    const sub = profile.sub;

    const res = await runCallback({ store, issueSession, profile, returnTo: "/projects" });

    expect(res.status).toBe(302);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.redirectTo).toBe(`${APP_ORIGIN}/projects`);
    const created = await pool.query<{ id: string; email_verified: boolean; password_hash: string | null }>(
      "SELECT id, email_verified, password_hash FROM users WHERE email = $1",
      [email],
    );
    if (created.rows[0]) userIds.push(created.rows[0].id); // register for cleanup before asserting
    expect(created.rows).toHaveLength(1);
    expect(created.rows[0]?.email_verified).toBe(true);
    expect(created.rows[0]?.password_hash).toBeNull(); // OAuth-only account, password login fails closed
    expect(calls[0]?.userId).toBe(created.rows[0]!.id);
    const identity = await pool.query(
      "SELECT user_id FROM user_oauth_identities WHERE provider = $1 AND provider_user_id = $2",
      [PROVIDER, sub],
    );
    expect(identity.rows[0]?.user_id).toBe(created.rows[0]!.id);
    const membership = await pool.query("SELECT 1 FROM memberships WHERE user_id = $1", [created.rows[0]!.id]);
    expect(membership.rows).toHaveLength(1);
  });

  test("invite-only policy refuses a fresh OAuth identity without creating an account", async () => {
    const store = makeStateStore();
    const { calls, issueSession } = issuerSpy();
    const profile = makeProfile();

    const res = await runCallback({ store, issueSession, profile, allowNewUsers: false });

    expect(flag(res, "reason")).toBe("invite_required");
    expect(calls).toHaveLength(0);
    expect((await pool.query("SELECT 1 FROM users WHERE email = $1", [profile.email])).rows).toHaveLength(0);
  });

  test("create-race: the step-6 re-read re-runs the full collision ladder, never blind-links", async () => {
    // The ladder reaches step 6 (create), the INSERT loses the race, and the
    // re-read must re-apply the collision checks (Policy B + disabled) on the row
    // the racer committed rather than blindly linking. poolWithCreateRace forces
    // the step-5 email lookup to miss and the INSERT to return no row, so both
    // scenarios genuinely exercise `linkExistingAndLogin(racedUser)` at step 6 —
    // a blind-link regression there would be caught by Scenario B.
    // Scenario A: the racing row is a verified account → link + log in.
    const racedEmail = `${crypto.randomUUID()}@example.com`;
    const racedSub = `sub-${crypto.randomUUID()}`;
    const racedUserId = await seedUser({ email: racedEmail, passwordHash: "argon2-hash", emailVerified: true });
    {
      const store = makeStateStore();
      const { calls, issueSession } = issuerSpy();
      const res = await runCallback({
        store,
        issueSession,
        pool: poolWithCreateRace(),
        profile: makeProfile({ sub: racedSub, email: racedEmail }),
      });
      expect(res.status).toBe(302);
      expect(calls).toEqual([{ userId: racedUserId, redirectTo: `${APP_ORIGIN}/` }]);
      const identity = await pool.query("SELECT user_id FROM user_oauth_identities WHERE provider_user_id = $1", [
        racedSub,
      ]);
      expect(identity.rows[0]?.user_id).toBe(racedUserId); // linked to the raced row, not a new one
    }
    // Scenario B: a disabled row wins the race → the re-ladder still refuses,
    // proving the step-6 re-read does not skip the collision checks (blind-link
    // guard). This is the case that fails if step 6 links without re-checking.
    {
      const disabledEmail = `${crypto.randomUUID()}@example.com`;
      const disabledSub = `sub-${crypto.randomUUID()}`;
      await seedUser({ email: disabledEmail, passwordHash: "argon2-hash", emailVerified: true, disabled: true });
      const store = makeStateStore();
      const { calls, issueSession } = issuerSpy();
      const res = await runCallback({
        store,
        issueSession,
        pool: poolWithCreateRace(),
        profile: makeProfile({ sub: disabledSub, email: disabledEmail }),
      });
      expect(flag(res, "reason")).toBe("account_disabled");
      expect(calls).toHaveLength(0);
      const identity = await pool.query("SELECT 1 FROM user_oauth_identities WHERE provider_user_id = $1", [
        disabledSub,
      ]);
      expect(identity.rows).toHaveLength(0);
    }
  });
});

describe.skipIf(!available)("pre-account guards (real core, fake adapter)", () => {
  const KEY = oauthStateKey(PROVIDER, "st");
  const drive = (
    store: OAuthStateStore,
    opts: { profile?: OAuthProfile; cookieState?: string | null } = {},
  ): Promise<Response> =>
    resolveOAuthCallback<FakeConfig, FakeToken>({
      adapter: makeAdapter({ profile: opts.profile ?? makeProfile() }),
      pool,
      redis: store,
      config: CONFIG,
      code: "auth-code",
      state: "st",
      cookieState: opts.cookieState === undefined ? "st" : opts.cookieState,
      appOrigin: APP_ORIGIN,
      issueSession: async () => new Response(null, { status: 302 }),
    });

  test("CSRF state-cookie mismatch → state_mismatch, before the state is consumed", async () => {
    const store = makeStateStore();
    await store.set(KEY, JSON.stringify({ verifier: "v", returnTo: "/" }), "EX", 600);
    const res = await drive(store, { cookieState: null });
    expect(flag(res, "reason")).toBe("state_mismatch");
    expect(store.has(KEY)).toBe(true); // single-use state not spent on a rejected callback
  });

  test("no matching Redis state (expired / already used) → state_expired", async () => {
    const res = await drive(makeStateStore());
    expect(flag(res, "reason")).toBe("state_expired");
  });

  test("unparseable state record → invalid_state", async () => {
    const store = makeStateStore();
    await store.set(KEY, "not-json", "EX", 600);
    expect(flag(await drive(store), "reason")).toBe("invalid_state");
  });

  test("parsed record with a non-string verifier or returnTo → invalid_state, never a 500", async () => {
    // A forged/corrupted record must fail closed before the adapter or
    // normalizeReturnTo sees a non-string field.
    const nonStringVerifier = makeStateStore();
    await nonStringVerifier.set(KEY, JSON.stringify({ verifier: 123, returnTo: "/" }), "EX", 600);
    expect(flag(await drive(nonStringVerifier), "reason")).toBe("invalid_state");

    const nonStringReturnTo = makeStateStore();
    await nonStringReturnTo.set(KEY, JSON.stringify({ verifier: "v", returnTo: { evil: true } }), "EX", 600);
    expect(flag(await drive(nonStringReturnTo), "reason")).toBe("invalid_state");
  });

  test("verified profile without an email → no_email", async () => {
    const store = makeStateStore();
    await store.set(KEY, JSON.stringify({ verifier: "v", returnTo: "/" }), "EX", 600);
    const res = await drive(store, { profile: makeProfile({ email: undefined }) });
    expect(flag(res, "reason")).toBe("no_email");
  });
});
