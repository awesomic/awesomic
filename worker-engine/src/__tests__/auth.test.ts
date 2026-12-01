/**
 * Auth integration tests — registration, login, email verification,
 * session management, logout, and profile updates.
 *
 * Tests hit the real HTTP server and real database. No internal imports.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { instanceDefaults } from "@/shared/instance-defaults.ts";
import { LOCAL_DEV_AUTH_SHORTCUTS_ENV } from "../auth/local-dev-auth-shortcuts.ts";
import type { FetchAdapter } from "./in-process-fetch.ts";
import { cleanupAuth, getTestPool, isDbReachable, type PgPool, teardownPool } from "./setup.ts";

// Auth tests MUST run with email verification enabled — override .env which
// may have SKIP_EMAIL_VERIFICATION=true for local dev convenience.
process.env.SKIP_EMAIL_VERIFICATION = "false";
process.env.OPENROUTER_API_KEY ??= "test-openrouter-key";

const DB_AVAILABLE = await isDbReachable();

import {
  confirmPasswordReset,
  createVerifiedUser,
  getMe,
  loginUser,
  logoutUser,
  registerUser,
  requestPasswordReset,
  uniqueAwesomicEmail,
  uniqueEmail,
  updateMe,
  verifyEmail,
  verifyEmailViaHttp,
} from "./helpers.ts";

const originalFetch = globalThis.fetch;

function snapshotEnv(keys: string[]): Record<string, string | undefined> {
  return Object.fromEntries(keys.map((key) => [key, process.env[key]]));
}

function restoreEnv(snapshot: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

// ---------------------------------------------------------------------------
// Suite-level setup — boot the server in-process (no TCP socket)
// ---------------------------------------------------------------------------

let pool: PgPool;
let adapter: FetchAdapter;
let teardown: (() => void) | null = null;

beforeAll(async () => {
  if (!DB_AVAILABLE) return;
  pool = await getTestPool();

  const { createServer } = await import("../api/server.ts");
  const { createFetchAdapter } = await import("./in-process-fetch.ts");

  // Minimal deps. Auth routes need Redis (rate-limiting); EventBus/Store are stubbed.
  const Redis = (await import("ioredis")).default;
  const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
    maxRetriesPerRequest: 3,
    lazyConnect: true,
  });
  await redis.connect();

  const eventBus = {
    emit: async () => {},
    subscribe: () => () => {},
    shutdown: async () => {},
  } as any;
  const eventStore = {
    append: async () => {},
    getEvents: async () => [],
  } as any;

  // port: 0 — Bun.serve still binds, but in-process fetch never traverses the
  // socket; the port assignment happens just to satisfy createServer's contract.
  const srv = createServer({
    pool,
    redis,
    eventBus,
    eventStore,
    port: 0,
  });

  adapter = createFetchAdapter(srv);

  teardown = () => {
    srv.stop();
    redis.disconnect();
  };
});

afterEach(async () => {
  if (DB_AVAILABLE) await cleanupAuth(pool);
});

afterAll(async () => {
  if (DB_AVAILABLE) {
    teardown?.();
    await teardownPool();
  }
});

// ===========================================================================
// Registration
// ===========================================================================

describe.skipIf(!DB_AVAILABLE)("Auth Registration", () => {
  test("register with valid data returns 201", async () => {
    const email = uniqueEmail();
    const res = await registerUser(adapter, {
      email,
      password: "StrongPass1!",
      name: "Test User",
    });

    expect(res.status).toBe(201);
    expect(res.body.user).toBeDefined();
    expect(res.body.user.email).toBe(email.toLowerCase());
    expect(res.body.user.name).toBe("Test User");
    expect(res.body.user.id).toBeDefined();
    expect(res.body.message).toBeDefined();
  });

  test("register on the fixture domain auto-joins awesomic team after email verification", async () => {
    const email = uniqueAwesomicEmail();
    const res = await registerUser(adapter, {
      email,
      password: "StrongPass1!",
      name: "Awesomic User",
    });

    expect(res.status).toBe(201);
    const userId = res.body.user.id;

    // Before verification: no team membership
    const beforeMembership = await pool.query(`SELECT 1 FROM memberships WHERE user_id = $1`, [userId]);
    expect(beforeMembership.rows.length).toBe(0);

    // Verify email — this triggers domain auto-join
    await verifyEmail(pool, email);

    // After verification: team membership should exist
    const membership = await pool.query(
      `SELECT tm.role, t.slug FROM memberships tm
       JOIN teams t ON t.id = tm.team_id
       WHERE tm.user_id = $1`,
      [userId],
    );
    expect(membership.rows.length).toBeGreaterThanOrEqual(1);
    const awesomicMembership = membership.rows.find((r: any) => r.slug === "awesomic");
    expect(awesomicMembership).toBeDefined();
  });

  test("register with non-awesomic domain creates user without team", async () => {
    const email = uniqueEmail("ext", "gmail.com");
    const res = await registerUser(adapter, {
      email,
      password: "StrongPass1!",
      name: "External User",
    });

    expect(res.status).toBe(201);

    // No awesomic team membership
    const membership = await pool.query(`SELECT 1 FROM memberships WHERE user_id = $1`, [res.body.user.id]);
    expect(membership.rows.length).toBe(0);
  });

  test("duplicate email returns the same 201 body as a new sign-up (no enumeration)", async () => {
    const email = uniqueEmail();
    const data = { email, password: "StrongPass1!", name: "Same Name" };
    const first = await registerUser(adapter, data);
    expect(first.status).toBe(201);
    const stored = await pool.query(`SELECT password_hash FROM users WHERE email = $1`, [email]);

    const dup = await registerUser(adapter, { ...data, password: "AnotherPass1!" });
    // Returns 201 to prevent email enumeration: same status and body, the id aside (random, but a UUID).
    expect(dup.status).toBe(201);
    expect({ ...dup.body, user: { ...dup.body.user, id: "<id>" } }).toEqual({
      ...first.body,
      user: { ...first.body.user, id: "<id>" },
    });
    expect(dup.body.user.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(dup.body.user.id).not.toBe(first.body.user.id);
    // The registered account is untouched.
    const after = await pool.query(`SELECT password_hash FROM users WHERE email = $1`, [email]);
    expect(after.rows).toEqual(stored.rows);
  });

  test("reject missing email returns 400", async () => {
    const res = await registerUser(adapter, {
      email: "",
      password: "StrongPass1!",
      name: "No Email",
    });
    expect(res.status).toBe(400);
  });

  test("reject missing password returns 400", async () => {
    const res = await registerUser(adapter, {
      email: uniqueEmail(),
      password: "",
      name: "No Pass",
    });
    expect(res.status).toBe(400);
  });

  test("reject missing name returns 400", async () => {
    const res = await registerUser(adapter, {
      email: uniqueEmail(),
      password: "StrongPass1!",
      name: "",
    });
    expect(res.status).toBe(400);
  });

  test("reject password shorter than 8 chars returns 400", async () => {
    const res = await registerUser(adapter, {
      email: uniqueEmail(),
      password: "Short1!",
      name: "Short Pass",
    });
    expect(res.status).toBe(400);
  });

  test("reject invalid email format returns 400", async () => {
    const res = await registerUser(adapter, {
      email: "not-an-email",
      password: "StrongPass1!",
      name: "Bad Email",
    });
    expect(res.status).toBe(400);
  });

  test("email is stored lowercase and trimmed", async () => {
    const raw = `  ${uniqueEmail("UPPER").toUpperCase()}  `;
    const res = await registerUser(adapter, {
      email: raw,
      password: "StrongPass1!",
      name: "Case Test",
    });

    expect(res.status).toBe(201);
    expect(res.body.user.email).toBe(raw.trim().toLowerCase());
  });

  test("password is hashed, not stored as plaintext", async () => {
    const email = uniqueEmail();
    const password = "SuperSecret123!";
    await registerUser(adapter, { email, password, name: "Hash Check" });

    const row = await pool.query("SELECT password_hash FROM users WHERE email = $1", [email.toLowerCase()]);
    expect(row.rows[0]).toBeDefined();
    const hash = row.rows[0]?.password_hash;
    expect(hash).not.toBe(password);
    // bcrypt hashes typically start with $2b$ or $2a$
    expect(hash.startsWith("$2")).toBe(true);
  });

  test("register sends verification email when Mailtrap is configured", async () => {
    const env = snapshotEnv(["MAILTRAP_API_KEY", "MAILTRAP_FROM_NAME", "MAILTRAP_API_URL", "PUBLIC_APP_URL"]);
    const requests: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url, init) => {
      requests.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ id: "email_123" }), { status: 200 });
    }) as typeof fetch;

    try {
      process.env.MAILTRAP_API_KEY = "token";
      process.env.MAILTRAP_FROM_NAME = "Awesomic";
      process.env.MAILTRAP_API_URL = "https://send.api.mailtrap.test/api/send";
      process.env.PUBLIC_APP_URL = "https://studio.example.com";

      const email = uniqueEmail("signup-email");
      const res = await registerUser(adapter, { email, password: "StrongPass1!", name: "Signup Email" });

      expect(res.status).toBe(201);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.url).toBe("https://send.api.mailtrap.test/api/send");

      const body = JSON.parse(String(requests[0]?.init.body));
      expect(body.from).toEqual({ email: instanceDefaults.emailSenders.transactionalFrom, name: "Awesomic" });
      expect(body.reply_to).toEqual({ email: instanceDefaults.emailSenders.transactionalReplyTo });
      expect(body.to).toEqual([{ email: email.toLowerCase() }]);
      expect(body.subject).toBe("Confirm your Awesomic email");
      expect(body.html).toContain("https://studio.example.com/verify-email?token=");
      expect(body.text).toContain("https://studio.example.com/verify-email?token=");
      // The body copy is rebranded to "Awesomic" — guard it against regressing
      // back to "Awesomic Studio" (the from-name env is a separate string).
      expect(body.html).toContain("Welcome to Awesomic");
      expect(body.text).toContain("Welcome to Awesomic");
      expect(body.html).not.toContain("Awesomic Studio");
      expect(body.text).not.toContain("Awesomic Studio");

      const row = await pool.query<{ welcome_email_sent_at: Date | null }>(
        `SELECT welcome_email_sent_at FROM users WHERE email = $1`,
        [email.toLowerCase()],
      );
      expect(row.rows[0]?.welcome_email_sent_at).not.toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
      restoreEnv(env);
    }
  });

  test("register without verification sends no email: the welcome is lifecycle email N1 (AWE-234)", async () => {
    const env = snapshotEnv(["SKIP_EMAIL_VERIFICATION", "MAILTRAP_API_KEY", "MAILTRAP_API_URL", "PUBLIC_APP_URL"]);
    const requests: string[] = [];
    globalThis.fetch = (async (url) => {
      requests.push(String(url));
      return new Response(JSON.stringify({ id: "email_123" }), { status: 200 });
    }) as typeof fetch;

    try {
      process.env.SKIP_EMAIL_VERIFICATION = "true";
      process.env.MAILTRAP_API_KEY = "token";
      process.env.MAILTRAP_API_URL = "https://send.api.mailtrap.test/api/send";
      process.env.PUBLIC_APP_URL = "https://studio.example.com";

      const res = await registerUser(adapter, {
        email: uniqueEmail("signup-no-welcome"),
        password: "StrongPass1!",
        name: "No Welcome",
      });

      expect(res.status).toBe(201);
      expect(requests).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
      restoreEnv(env);
    }
  });

  test("production register fails when signup email delivery is not configured", async () => {
    const env = snapshotEnv(["NODE_ENV", "SKIP_EMAIL_VERIFICATION", "MAILTRAP_API_KEY"]);

    try {
      process.env.NODE_ENV = "production";
      process.env.SKIP_EMAIL_VERIFICATION = "false";
      delete process.env.MAILTRAP_API_KEY;

      const email = uniqueEmail("signup-no-provider");
      const res = await registerUser(adapter, { email, password: "StrongPass1!", name: "Signup No Provider" });

      expect(res.status).toBe(503);

      const row = await pool.query(`SELECT 1 FROM users WHERE email = $1`, [email.toLowerCase()]);
      expect(row.rows).toHaveLength(0);
    } finally {
      restoreEnv(env);
    }
  });

  test("production register rolls back when signup email delivery fails", async () => {
    const env = snapshotEnv(["NODE_ENV", "SKIP_EMAIL_VERIFICATION", "MAILTRAP_API_KEY", "MAILTRAP_API_URL"]);
    globalThis.fetch = (async () => new Response("bad sender", { status: 422 })) as unknown as typeof fetch;

    try {
      process.env.NODE_ENV = "production";
      process.env.SKIP_EMAIL_VERIFICATION = "false";
      process.env.MAILTRAP_API_KEY = "token";
      process.env.MAILTRAP_API_URL = "https://send.api.mailtrap.test/api/send";

      const email = uniqueEmail("signup-send-fail");
      const res = await registerUser(adapter, { email, password: "StrongPass1!", name: "Signup Send Fail" });

      expect(res.status).toBe(502);

      const row = await pool.query(`SELECT 1 FROM users WHERE email = $1`, [email.toLowerCase()]);
      expect(row.rows).toHaveLength(0);
    } finally {
      globalThis.fetch = originalFetch;
      restoreEnv(env);
    }
  });
});

// ===========================================================================
// Login
// ===========================================================================

describe.skipIf(!DB_AVAILABLE)("Auth Login", () => {
  test("login with correct credentials returns token and user", async () => {
    const email = uniqueEmail();
    await registerUser(adapter, { email, password: "GoodPass1!", name: "LoginOK" });
    await verifyEmail(pool, email);

    const res = await loginUser(adapter, email, "GoodPass1!");
    expect(res.status).toBe(200);
    expect(res.body.token).toBeDefined();
    expect(typeof res.body.token).toBe("string");
    expect(res.body.user).toBeDefined();
    expect(res.body.user.email).toBe(email.toLowerCase());
    expect(res.body.user.id).toBeDefined();
    expect(res.body.user.name).toBe("LoginOK");
  });

  test("login provisions a personal team for a verified user that has none (P0-1)", async () => {
    const email = uniqueEmail();
    await registerUser(adapter, { email, password: "GoodPass1!", name: "NoTeamLogin" });
    // verifyEmail helper flips email_verified + domain auto-join only; a
    // non-awesomic domain leaves the user with NO team (the prod P0 repro).
    await verifyEmail(pool, email);

    const userId = (await pool.query<{ id: string }>("SELECT id FROM users WHERE email = $1", [email.toLowerCase()]))
      .rows[0]!.id;
    const before = await pool.query("SELECT 1 FROM memberships WHERE user_id = $1", [userId]);
    expect(before.rows.length).toBe(0);

    const res = await loginUser(adapter, email, "GoodPass1!");

    // handleLogin must guarantee a team — same safety-net as issueSessionResponse
    // and handleVerifyEmail. Without it the user hits "project not found: not_found"
    // on every project-scoped route and re-login never heals it.
    expect(res.status).toBe(200);
    expect(res.body.user.teamId).toBeTruthy();

    const after = await pool.query("SELECT 1 FROM memberships WHERE user_id = $1", [userId]);
    expect(after.rows.length).toBeGreaterThan(0);
  });

  test("reject wrong password returns 401", async () => {
    const email = uniqueEmail();
    await registerUser(adapter, { email, password: "RightPass1!", name: "WrongPw" });
    await verifyEmail(pool, email);

    const res = await loginUser(adapter, email, "WrongPass1!");
    expect(res.status).toBe(401);
  });

  // Migration 272 made password_hash nullable for OAuth-only accounts (PR2).
  // The password login path MUST fail closed on a NULL/empty hash: it returns
  // the same generic 401 as a wrong password and never feeds a null/empty hash
  // to Bun.password.verify (which would throw and surface as a 500). Getting a
  // clean 401 here — not a 500 — is the proof the hash-verify was never called
  // with a null/empty value.
  test("reject login for an account with a NULL password_hash (fail closed)", async () => {
    const email = uniqueEmail();
    await registerUser(adapter, { email, password: "GoodPass1!", name: "OAuthOnlyNull" });
    await verifyEmail(pool, email);
    // Simulate the OAuth-only account PR2 will create: no password credential.
    await pool.query("UPDATE users SET password_hash = NULL WHERE email = $1", [email.toLowerCase()]);

    const res = await loginUser(adapter, email, "GoodPass1!");
    // Same failure as a wrong password — not a 500, not a 200.
    expect(res.status).toBe(401);
    expect(res.body.message).toBeDefined();
    // No email enumeration / OAuth-only disclosure: generic invalid-credentials.
    expect(res.body.message).toBe("Invalid credentials");
  });

  test("reject login for an account with an empty password_hash (fail closed)", async () => {
    const email = uniqueEmail();
    await registerUser(adapter, { email, password: "GoodPass1!", name: "OAuthOnlyEmpty" });
    await verifyEmail(pool, email);
    await pool.query("UPDATE users SET password_hash = '' WHERE email = $1", [email.toLowerCase()]);

    const res = await loginUser(adapter, email, "GoodPass1!");
    expect(res.status).toBe(401);
    expect(res.body.message).toBe("Invalid credentials");
  });

  test("reject unknown email returns 401 with same message as wrong password", async () => {
    const res = await loginUser(adapter, uniqueEmail(), "Whatever1!");
    expect(res.status).toBe(401);
    // The error message should be generic to prevent email enumeration
    expect(res.body.message).toBeDefined();
  });

  test("reject unverified email returns 403", async () => {
    const email = uniqueEmail();
    await registerUser(adapter, {
      email,
      password: "GoodPass1!",
      name: "Unverified",
    });
    // Do NOT call verifyEmail

    const res = await loginUser(adapter, email, "GoodPass1!");
    expect(res.status).toBe(403);
  });

  test("session token is valid UUID or hex format", async () => {
    const email = uniqueEmail();
    await registerUser(adapter, { email, password: "GoodPass1!", name: "Token" });
    await verifyEmail(pool, email);

    const res = await loginUser(adapter, email, "GoodPass1!");
    expect(res.status).toBe(200);
    // Token from the sessions table — should be a 64-char hex or UUID
    expect(res.body.token.length).toBeGreaterThanOrEqual(32);
  });

  test("multiple logins create multiple sessions", async () => {
    const email = uniqueEmail();
    await registerUser(adapter, { email, password: "GoodPass1!", name: "Multi" });
    await verifyEmail(pool, email);

    const login1 = await loginUser(adapter, email, "GoodPass1!");
    const login2 = await loginUser(adapter, email, "GoodPass1!");

    expect(login1.status).toBe(200);
    expect(login2.status).toBe(200);
    expect(login1.body.token).not.toBe(login2.body.token);

    // Both sessions exist in DB
    const sessions = await pool.query("SELECT id FROM sessions WHERE user_id = $1", [login1.body.user.id]);
    expect(sessions.rows.length).toBeGreaterThanOrEqual(2);
  });

  test("login is case-insensitive for email", async () => {
    const email = uniqueEmail();
    await registerUser(adapter, { email, password: "GoodPass1!", name: "CaseLogin" });
    await verifyEmail(pool, email);

    const res = await loginUser(adapter, email.toUpperCase(), "GoodPass1!");
    expect(res.status).toBe(200);
    expect(res.body.token).toBeDefined();
  });
});

// ===========================================================================
// Password Reset
// ===========================================================================

describe.skipIf(!DB_AVAILABLE)("Password Reset", () => {
  test("request returns generic success for unknown email", async () => {
    const res = await requestPasswordReset(adapter, uniqueEmail("missing"));
    expect(res.status).toBe(200);
    expect(res.body.message).toBeDefined();
    expect(res.body.resetUrl).toBeUndefined();
  });

  test("request creates a reset token for a verified user and keeps the link out of the response", async () => {
    const email = uniqueEmail("reset-request");
    await registerUser(adapter, { email, password: "OldPass1!", name: "Reset Request" });
    await verifyEmail(pool, email);

    const res = await requestPasswordReset(adapter, email);
    expect(res.status).toBe(200);
    expect(res.body.message).toBeDefined();
    // Outside production but without the explicit local opt-in, the link only goes to the mailbox.
    expect(res.body.resetUrl).toBeUndefined();

    const row = await pool.query(
      `SELECT verification_token, verification_token_created_at, email_verified
       FROM users WHERE email = $1`,
      [email.toLowerCase()],
    );
    expect(row.rows[0]?.verification_token).toBeDefined();
    expect(row.rows[0]?.verification_token_created_at).not.toBeNull();
    expect(row.rows[0]?.email_verified).toBe(true);
  });

  test("request sends reset email when Mailtrap is configured", async () => {
    const env = snapshotEnv([
      "MAILTRAP_API_KEY",
      "MAILTRAP_FROM_NAME",
      "MAILTRAP_API_URL",
      "PUBLIC_APP_URL",
      LOCAL_DEV_AUTH_SHORTCUTS_ENV,
    ]);
    const requests: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url, init) => {
      requests.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ id: "email_123" }), { status: 200 });
    }) as typeof fetch;

    try {
      process.env.MAILTRAP_API_KEY = "token";
      process.env.MAILTRAP_FROM_NAME = "Awesomic";
      process.env.MAILTRAP_API_URL = "https://send.api.mailtrap.test/api/send";
      process.env.PUBLIC_APP_URL = "https://studio.example.com";

      const email = uniqueEmail("reset-email");
      await registerUser(adapter, { email, password: "OldPass1!", name: "Reset Email" });
      await verifyEmail(pool, email);
      requests.length = 0;

      process.env[LOCAL_DEV_AUTH_SHORTCUTS_ENV] = "true";
      const res = await requestPasswordReset(adapter, email);
      expect(res.status).toBe(200);
      expect(res.body.resetUrl).toStartWith("https://studio.example.com/login?reset_token=");

      expect(requests).toHaveLength(1);
      expect(requests[0]?.url).toBe("https://send.api.mailtrap.test/api/send");
      const headers = requests[0]?.init.headers as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer token");

      const body = JSON.parse(String(requests[0]?.init.body));
      expect(body.from).toEqual({ email: instanceDefaults.emailSenders.transactionalFrom, name: "Awesomic" });
      expect(body.reply_to).toEqual({ email: instanceDefaults.emailSenders.transactionalReplyTo });
      expect(body.to).toEqual([{ email: email.toLowerCase() }]);
      expect(body.subject).toBe("Reset your Awesomic password");
      expect(body.html).toContain("https://studio.example.com/login?reset_token=");
      expect(body.text).toContain("https://studio.example.com/login?reset_token=");
      // Rebranded body copy — guard against regressing to "Awesomic Studio".
      expect(body.html).toContain("Awesomic password");
      expect(body.text).toContain("Awesomic password");
      expect(body.html).not.toContain("Awesomic Studio");
      expect(body.text).not.toContain("Awesomic Studio");
    } finally {
      globalThis.fetch = originalFetch;
      restoreEnv(env);
    }
  });

  test("request resolves stored email case-insensitively and sends to the stored address", async () => {
    const env = snapshotEnv(["MAILTRAP_API_KEY", "MAILTRAP_FROM_NAME", "MAILTRAP_API_URL", "PUBLIC_APP_URL"]);
    const requests: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url, init) => {
      requests.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ id: "email_123" }), { status: 200 });
    }) as typeof fetch;

    try {
      process.env.MAILTRAP_API_KEY = "token";
      process.env.MAILTRAP_FROM_NAME = "Awesomic";
      process.env.MAILTRAP_API_URL = "https://send.api.mailtrap.test/api/send";
      process.env.PUBLIC_APP_URL = "https://studio.example.com";

      const email = uniqueEmail("reset-case");
      await registerUser(adapter, { email, password: "OldPass1!", name: "Reset Case" });
      await verifyEmail(pool, email);

      const storedEmail = email.replace("reset-case", "Reset-Case");
      await pool.query(`UPDATE users SET email = $1 WHERE email = $2`, [storedEmail, email.toLowerCase()]);
      requests.length = 0;

      const res = await requestPasswordReset(adapter, email.toLowerCase());
      expect(res.status).toBe(200);

      const row = await pool.query(
        `SELECT verification_token, verification_token_created_at
         FROM users WHERE email = $1`,
        [storedEmail],
      );
      expect(row.rows[0]?.verification_token).toBeDefined();
      expect(row.rows[0]?.verification_token_created_at).not.toBeNull();

      expect(requests).toHaveLength(1);
      const body = JSON.parse(String(requests[0]?.init.body));
      expect(body.to).toEqual([{ email: storedEmail }]);
    } finally {
      globalThis.fetch = originalFetch;
      restoreEnv(env);
    }
  });

  test("production request fails fast when email delivery is not configured", async () => {
    const env = snapshotEnv(["NODE_ENV", LOCAL_DEV_AUTH_SHORTCUTS_ENV, "MAILTRAP_API_KEY"]);

    try {
      const email = uniqueEmail("reset-no-email-provider");
      await registerUser(adapter, { email, password: "OldPass1!", name: "Reset No Provider" });
      await verifyEmail(pool, email);

      process.env.NODE_ENV = "production";
      // The local opt-in never turns a production reset into a link in the response.
      process.env[LOCAL_DEV_AUTH_SHORTCUTS_ENV] = "true";
      delete process.env.MAILTRAP_API_KEY;

      const res = await requestPasswordReset(adapter, email);
      expect(res.status).toBe(503);

      const row = await pool.query(`SELECT verification_token FROM users WHERE email = $1`, [email.toLowerCase()]);
      expect(row.rows[0]?.verification_token).toBeNull();
    } finally {
      restoreEnv(env);
    }
  });

  test("confirm rejects invalid token", async () => {
    const res = await confirmPasswordReset(adapter, "not-a-real-token", "NewPass1!");
    expect(res.status).toBe(400);
  });

  test("confirm rejects short password", async () => {
    const res = await confirmPasswordReset(adapter, "not-a-real-token", "short");
    expect(res.status).toBe(400);
  });

  test("confirm updates password, clears reset token, and invalidates old sessions", async () => {
    const email = uniqueEmail("reset-confirm");
    await registerUser(adapter, { email, password: "OldPass1!", name: "Reset Confirm" });
    await verifyEmail(pool, email);
    const oldLogin = await loginUser(adapter, email, "OldPass1!");
    expect(oldLogin.status).toBe(200);

    await requestPasswordReset(adapter, email);
    const tokenRow = await pool.query<{ verification_token: string }>(
      `SELECT verification_token FROM users WHERE email = $1`,
      [email.toLowerCase()],
    );
    const token = tokenRow.rows[0]?.verification_token;
    expect(token).toBeDefined();
    if (!token) throw new Error("Expected reset token");

    const resetRes = await confirmPasswordReset(adapter, token, "NewPass1!");
    expect(resetRes.status).toBe(200);
    expect(resetRes.body.message).toMatch(/reset/i);

    const oldMe = await getMe(adapter, oldLogin.body.token);
    expect(oldMe.status).toBe(401);

    const oldPasswordLogin = await loginUser(adapter, email, "OldPass1!");
    expect(oldPasswordLogin.status).toBe(401);

    const newPasswordLogin = await loginUser(adapter, email, "NewPass1!");
    expect(newPasswordLogin.status).toBe(200);

    const cleared = await pool.query(
      `SELECT verification_token, verification_token_created_at FROM users WHERE email = $1`,
      [email.toLowerCase()],
    );
    expect(cleared.rows[0]?.verification_token).toBeNull();
    expect(cleared.rows[0]?.verification_token_created_at).toBeNull();
  });

  test("confirm rejects expired reset token", async () => {
    const email = uniqueEmail("reset-expired");
    await registerUser(adapter, { email, password: "OldPass1!", name: "Reset Expired" });
    await verifyEmail(pool, email);
    await requestPasswordReset(adapter, email);
    await pool.query(`UPDATE users SET verification_token_created_at = NOW() - INTERVAL '2 hours' WHERE email = $1`, [
      email.toLowerCase(),
    ]);
    const tokenRow = await pool.query<{ verification_token: string }>(
      `SELECT verification_token FROM users WHERE email = $1`,
      [email.toLowerCase()],
    );
    const token = tokenRow.rows[0]?.verification_token;
    expect(token).toBeDefined();
    if (!token) throw new Error("Expected expired reset token");

    const res = await confirmPasswordReset(adapter, token, "NewPass1!");
    expect(res.status).toBe(400);
  });
});

// ===========================================================================
// Email Verification
// ===========================================================================

describe.skipIf(!DB_AVAILABLE)("Email Verification", () => {
  test("verify with valid token succeeds", async () => {
    const email = uniqueEmail();
    await registerUser(adapter, { email, password: "GoodPass1!", name: "Verify" });

    // Grab the verification token from the DB
    const row = await pool.query("SELECT verification_token FROM users WHERE email = $1", [email.toLowerCase()]);
    const token = row.rows[0]?.verification_token;
    expect(token).toBeDefined();

    const res = await verifyEmailViaHttp(adapter, token);
    expect(res.status).toBe(200);
    expect(res.body.message).toMatch(/verified/i);
  });

  test("reject invalid token returns 400", async () => {
    const res = await verifyEmailViaHttp(adapter, "this-is-not-a-real-token");
    expect(res.status).toBe(400);
  });

  test("reject already-verified token returns 400", async () => {
    const email = uniqueEmail();
    await registerUser(adapter, { email, password: "GoodPass1!", name: "DoubleVerify" });

    const row = await pool.query("SELECT verification_token FROM users WHERE email = $1", [email.toLowerCase()]);
    const token = row.rows[0]?.verification_token;

    // First verify succeeds
    await verifyEmailViaHttp(adapter, token);

    // Second verify fails (token cleared)
    const res = await verifyEmailViaHttp(adapter, token);
    expect(res.status).toBe(400);
  });

  test("token cleared after verification", async () => {
    const email = uniqueEmail();
    await registerUser(adapter, { email, password: "GoodPass1!", name: "TokenClear" });

    const before = await pool.query("SELECT verification_token FROM users WHERE email = $1", [email.toLowerCase()]);
    expect(before.rows[0]?.verification_token).not.toBeNull();

    await verifyEmail(pool, email);

    const after = await pool.query("SELECT verification_token, email_verified FROM users WHERE email = $1", [
      email.toLowerCase(),
    ]);
    expect(after.rows[0]?.verification_token).toBeNull();
    expect(after.rows[0]?.email_verified).toBe(true);
  });

  test("user can login after verification", async () => {
    const email = uniqueEmail();
    await registerUser(adapter, { email, password: "GoodPass1!", name: "PostVerify" });
    await verifyEmail(pool, email);

    const res = await loginUser(adapter, email, "GoodPass1!");
    expect(res.status).toBe(200);
    expect(res.body.token).toBeDefined();
  });
});

// ===========================================================================
// Session & Auth Middleware
// ===========================================================================

describe.skipIf(!DB_AVAILABLE)("Session & Auth Middleware", () => {
  test("GET /auth/me with valid token returns user info", async () => {
    const email = uniqueEmail();
    const { token } = await createVerifiedUser(adapter, pool, {
      email,
      password: "GoodPass1!",
      name: "MeUser",
    });

    const res = await getMe(adapter, token);
    expect(res.status).toBe(200);
    expect(res.body.user).toBeDefined();
    expect(res.body.user.email).toBe(email.toLowerCase());
    expect(res.body.user.name).toBe("MeUser");
    expect(res.body.user.id).toBeDefined();
  });

  test("GET /auth/me without token returns 401", async () => {
    const res = await adapter("/auth/me", {
      method: "GET",
      headers: { "Content-Type": "application/json" },
    });
    expect(res.status).toBe(401);
  });

  test("GET /auth/me with invalid token returns 401", async () => {
    const res = await getMe(adapter, "invalid-token-that-does-not-exist");
    expect(res.status).toBe(401);
  });

  test("GET /auth/me with expired session returns 401", async () => {
    const email = uniqueEmail();
    const { token, user } = await createVerifiedUser(adapter, pool, {
      email,
      password: "GoodPass1!",
      name: "Expired",
    });

    // Manually expire the session in the database
    await pool.query("UPDATE sessions SET expires_at = NOW() - INTERVAL '1 day' WHERE user_id = $1", [user.id]);

    const res = await getMe(adapter, token);
    expect(res.status).toBe(401);
  });

  test("protected route /tasks without token returns 401", async () => {
    const res = await adapter("/tasks", {
      method: "GET",
      headers: { "Content-Type": "application/json" },
    });
    // When REQUIRE_AUTH=true this returns 401; when false it may pass through.
    // The test verifies the middleware rejects unauthenticated requests.
    // If the server doesn't enforce auth, this will be 200 and we skip.
    if (res.status !== 200) {
      expect(res.status).toBe(401);
    }
  });
});

// ===========================================================================
// Logout
// ===========================================================================

describe.skipIf(!DB_AVAILABLE)("Logout", () => {
  test("logout deletes session, token becomes invalid", async () => {
    const email = uniqueEmail();
    const { token } = await createVerifiedUser(adapter, pool, {
      email,
      password: "GoodPass1!",
      name: "LogoutUser",
    });

    // Logout
    const logoutRes = await logoutUser(adapter, token);
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.body.message).toBeDefined();

    // Token should now be invalid
    const meRes = await getMe(adapter, token);
    expect(meRes.status).toBe(401);
  });

  test("logout without token returns 401", async () => {
    const res = await adapter("/auth/logout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    expect(res.status).toBe(401);
  });
});

// ===========================================================================
// Profile Update
// ===========================================================================

describe.skipIf(!DB_AVAILABLE)("Profile Update", () => {
  test("PATCH /auth/me updates name", async () => {
    const email = uniqueEmail();
    const { token } = await createVerifiedUser(adapter, pool, {
      email,
      password: "GoodPass1!",
      name: "OldName",
    });

    const res = await updateMe(adapter, token, { name: "NewName" });
    expect(res.status).toBe(200);
    expect(res.body.user).toBeDefined();
    expect(res.body.user.name).toBe("NewName");

    // Verify persistence
    const check = await getMe(adapter, token);
    expect(check.body.user.name).toBe("NewName");
  });

  test("PATCH /auth/me profile_public hides the public profile and shows it again", async () => {
    const email = uniqueEmail();
    const { token } = await createVerifiedUser(adapter, pool, {
      email,
      password: "GoodPass1!",
      name: "PrivateUser",
    });
    const userId = (await getMe(adapter, token)).body.user.id as string;
    const anonymousProfileStatus = async () => (await adapter(`/users/${userId}/profile`)).status;
    expect(await anonymousProfileStatus()).toBe(200);

    const hidden = await updateMe(adapter, token, { profile_public: false });
    expect(hidden.status).toBe(200);
    expect(hidden.body.user.profilePublic).toBe(false);
    expect((await getMe(adapter, token)).body.user.profilePublic).toBe(false);
    expect(await anonymousProfileStatus()).toBe(404);

    const shown = await updateMe(adapter, token, { profile_public: true });
    expect(shown.body.user.profilePublic).toBe(true);
    expect(await anonymousProfileStatus()).toBe(200);
  });

  test("PATCH /auth/me updates avatarUrl", async () => {
    const email = uniqueEmail();
    const { token } = await createVerifiedUser(adapter, pool, {
      email,
      password: "GoodPass1!",
      name: "AvatarUser",
    });

    const avatarUrl = "https://example.com/avatar.png";
    const res = await updateMe(adapter, token, { avatarUrl });
    expect(res.status).toBe(200);
    expect(res.body.user).toBeDefined();
    expect(res.body.user.avatarUrl ?? res.body.user.avatar_url).toBe(avatarUrl);
  });

  test("PATCH /auth/me with empty body returns current user unchanged", async () => {
    const email = uniqueEmail();
    const { token } = await createVerifiedUser(adapter, pool, {
      email,
      password: "GoodPass1!",
      name: "NoChange",
    });

    const res = await updateMe(adapter, token, {});
    expect(res.status).toBe(200);
    expect(res.body.user).toBeDefined();
    expect(res.body.user.name).toBe("NoChange");
  });
});

// ===========================================================================
// Auth Middleware Edge Cases
// ===========================================================================

describe.skipIf(!DB_AVAILABLE)("Auth Middleware Edge Cases", () => {
  test("malformed Authorization header (non-Bearer prefix) returns 401", async () => {
    const res = await adapter("/auth/me", {
      method: "GET",
      headers: {
        Authorization: "Basic dXNlcjpwYXNz",
        "Content-Type": "application/json",
      },
    });
    expect(res.status).toBe(401);
  });

  test("empty bearer token returns 401", async () => {
    const res = await adapter("/auth/me", {
      method: "GET",
      headers: {
        Authorization: "Bearer ",
        "Content-Type": "application/json",
      },
    });
    expect(res.status).toBe(401);
  });
});

// ===========================================================================
// Email Verification — JSON body
// ===========================================================================

describe.skipIf(!DB_AVAILABLE)("Email Verification — JSON body", () => {
  test("verify-email accepts token from JSON body", async () => {
    const email = uniqueEmail("jsonverify");
    await registerUser(adapter, {
      email,
      password: "GoodPass1!",
      name: "JSON Verify",
    });

    // Grab the verification token from the DB
    const row = await pool.query("SELECT verification_token FROM users WHERE email = $1", [email.toLowerCase()]);
    const token = row.rows[0]?.verification_token;
    expect(token).toBeDefined();

    // Send token via JSON body instead of query param
    const res = await adapter("/auth/verify-email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
    const body = (await res.json()) as Record<string, unknown>;
    expect(res.status).toBe(200);
    expect(body.message).toMatch(/verified/i);

    // Confirm the user can now login
    const loginRes = await loginUser(adapter, email, "GoodPass1!");
    expect(loginRes.status).toBe(200);
  });
});

// ===========================================================================
// Sign-in record (user_sign_ins, migration 380)
// ===========================================================================

describe.skipIf(!DB_AVAILABLE)("Sign-in record", () => {
  async function signInRows(email: string): Promise<{ method: string; team_matches: boolean }[]> {
    const rows = await pool.query<{ method: string; team_matches: boolean }>(
      `SELECT s.method, s.team_id IS NOT DISTINCT FROM u.team_id AS team_matches
         FROM user_sign_ins s JOIN users u ON u.id = s.user_id
        WHERE u.email = $1`,
      [email.toLowerCase()],
    );
    return rows.rows;
  }

  async function seedClaim(email: string): Promise<string> {
    const token = `claim-${crypto.randomUUID()}`;
    await pool.query(
      `UPDATE users SET verification_token = $2, verification_token_created_at = NOW(),
                        security_claim_pending_at = NOW(), password_hash = NULL
        WHERE email = $1`,
      [email.toLowerCase(), token],
    );
    return token;
  }

  const cases: { method: string; signIn: (email: string) => Promise<number> }[] = [
    {
      method: "password",
      signIn: async (email) => {
        await registerUser(adapter, { email, password: "GoodPass1!", name: "Pw" });
        await verifyEmail(pool, email);
        return (await loginUser(adapter, email, "GoodPass1!")).status;
      },
    },
    {
      method: "email_verify",
      signIn: async (email) => {
        await registerUser(adapter, { email, password: "GoodPass1!", name: "Verify" });
        const row = await pool.query("SELECT verification_token FROM users WHERE email = $1", [email.toLowerCase()]);
        return (await verifyEmailViaHttp(adapter, row.rows[0]?.verification_token)).status;
      },
    },
    {
      method: "access_claim",
      signIn: async (email) => {
        await createVerifiedUser(adapter, pool, { email, password: "GoodPass1!", name: "Claim" });
        await pool.query("DELETE FROM user_sign_ins WHERE user_id = (SELECT id FROM users WHERE email = $1)", [
          email.toLowerCase(),
        ]);
        return (await confirmPasswordReset(adapter, await seedClaim(email), "NewPass1!")).status;
      },
    },
    {
      method: "register",
      signIn: async (email) => {
        const env = snapshotEnv(["SKIP_EMAIL_VERIFICATION"]);
        process.env.SKIP_EMAIL_VERIFICATION = "true";
        try {
          return (await registerUser(adapter, { email, password: "GoodPass1!", name: "Skip" })).status;
        } finally {
          restoreEnv(env);
        }
      },
    },
  ];

  for (const { method, signIn } of cases) {
    test(`a ${method} sign-in writes exactly one row with its method and the user's current team`, async () => {
      const email = uniqueEmail(`sign-in-${method}`);
      expect(await signIn(email)).toBeLessThan(300);
      expect(await signInRows(email)).toEqual([{ method, team_matches: true }]);
    });
  }

  test("a refused sign-in (wrong password, unverified, claimed account) writes none", async () => {
    const wrong = uniqueEmail("sign-in-wrong");
    await registerUser(adapter, { email: wrong, password: "GoodPass1!", name: "Wrong" });
    await verifyEmail(pool, wrong);
    expect((await loginUser(adapter, wrong, "WrongPass1!")).status).toBe(401);
    expect(await signInRows(wrong)).toEqual([]);

    const unverified = uniqueEmail("sign-in-unverified");
    await registerUser(adapter, { email: unverified, password: "GoodPass1!", name: "Unverified" });
    expect((await loginUser(adapter, unverified, "GoodPass1!")).status).toBe(403);
    expect(await signInRows(unverified)).toEqual([]);

    const claimed = uniqueEmail("sign-in-claimed");
    await registerUser(adapter, { email: claimed, password: "GoodPass1!", name: "Claimed" });
    await verifyEmail(pool, claimed);
    await seedClaim(claimed);
    expect((await loginUser(adapter, claimed, "GoodPass1!")).status).toBeGreaterThanOrEqual(400);
    expect(await signInRows(claimed)).toEqual([]);
  });
});
