/**
 * HTTP helper functions for auth integration tests.
 *
 * Helpers go through a `FetchAdapter` so the same test surface works against
 * either a real TCP-bound server (legacy) or an in-process Bun.serve handler
 * (preferred — see in-process-fetch.ts:createFetchAdapter). Each helper
 * returns { status, body } for easy assertions.
 *
 * Bodies are typed as `any` because the auth system is being built
 * concurrently and we test response shapes via expect() assertions.
 */

import type { FetchAdapter } from "./in-process-fetch.ts";
import { FIXTURE_TEAM_EMAIL_DOMAIN, type PgPool } from "./setup.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type ApiResult = { status: number; body: any };

const JSON_HEADERS = { "Content-Type": "application/json" } as const;

export async function flushMicrotasks(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  options: { timeoutMs?: number; intervalMs?: number; label: string },
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const intervalMs = options.intervalMs ?? 10;
  const deadline = performance.now() + timeoutMs;

  while (performance.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(intervalMs);
  }
  if (await predicate()) return;
  throw new Error(`waitUntil(${options.label}) timed out after ${timeoutMs}ms`);
}

async function readBody(res: Response): Promise<any> {
  // Some endpoints return an empty body on 204 — guard so .json() doesn't throw.
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// ---- Registration & Login ------------------------------------------------

export async function registerUser(
  adapter: FetchAdapter,
  data: { email: string; password: string; name: string },
): Promise<ApiResult> {
  const res = await adapter("/auth/register", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(data),
  });
  return { status: res.status, body: await readBody(res) };
}

export async function loginUser(adapter: FetchAdapter, email: string, password: string): Promise<ApiResult> {
  const res = await adapter("/auth/login", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ email, password }),
  });
  return { status: res.status, body: await readBody(res) };
}

export async function requestPasswordReset(adapter: FetchAdapter, email: string): Promise<ApiResult> {
  const res = await adapter("/auth/password-reset/request", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ email }),
  });
  return { status: res.status, body: await readBody(res) };
}

export async function confirmPasswordReset(adapter: FetchAdapter, token: string, password: string): Promise<ApiResult> {
  const res = await adapter("/auth/password-reset/confirm", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ token, password }),
  });
  return { status: res.status, body: await readBody(res) };
}

// ---- Email verification (DB shortcut) ------------------------------------

/**
 * Mark a user as email-verified directly in the database.
 * This avoids needing to intercept verification emails in tests.
 * Also performs domain-based auto-join (matching handleVerifyEmail behavior).
 */
export async function verifyEmail(pool: PgPool, email: string): Promise<void> {
  const normalizedEmail = email.toLowerCase().trim();
  const result = await pool.query<{ id: string }>(
    "UPDATE users SET email_verified = true, verification_token = NULL, verification_token_created_at = NULL WHERE email = $1 RETURNING id",
    [normalizedEmail],
  );

  // Domain auto-join (mirrors handleVerifyEmail logic)
  const userId = result.rows[0]?.id;
  if (userId) {
    const domain = normalizedEmail.split("@")[1] ?? "";
    if (domain) {
      const teams = await pool.query<{ id: string }>(`SELECT id FROM teams WHERE $1 = ANY(domain_allowlist)`, [domain]);
      for (const team of teams.rows) {
        await pool.query(
          `INSERT INTO memberships (user_id, team_id, role)
           VALUES ($1, $2, 'member')
           ON CONFLICT (user_id, team_id) DO NOTHING`,
          [userId, team.id],
        );
        await pool.query(`UPDATE users SET team_id = $1 WHERE id = $2 AND team_id IS NULL`, [team.id, userId]);
      }
    }
  }
}

// ---- Convenience: register + verify + login in one call ------------------

export async function createVerifiedUser(
  adapter: FetchAdapter,
  pool: PgPool,
  data: { email: string; password: string; name: string },
): Promise<{ user: any; token: string }> {
  const reg = await registerUser(adapter, data);
  if (reg.status !== 201) {
    throw new Error(`registerUser failed (${reg.status}): ${JSON.stringify(reg.body)}`);
  }
  await verifyEmail(pool, data.email);
  const login = await loginUser(adapter, data.email, data.password);
  if (login.status !== 200) {
    throw new Error(`loginUser failed (${login.status}): ${JSON.stringify(login.body)}`);
  }
  return { user: login.body.user, token: login.body.token as string };
}

// ---- Auth header builder -------------------------------------------------

export function authHeader(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

// ---- Unique email generator ----------------------------------------------

let emailCounter = 0;

/**
 * Generate a unique email address for a test.
 * Uses a combination of timestamp and counter to avoid collisions
 * even when tests run in parallel.
 */
export function uniqueEmail(prefix = "test", domain = "example.com"): string {
  emailCounter++;
  return `${prefix}-${Date.now()}-${emailCounter}-${Math.random().toString(36).slice(2, 8)}@${domain}`;
}

/**
 * Generate a unique email on the fixture team's auto-join domain (`FIXTURE_TEAM_EMAIL_DOMAIN`).
 */
export function uniqueAwesomicEmail(prefix = "test"): string {
  return uniqueEmail(prefix, FIXTURE_TEAM_EMAIL_DOMAIN);
}

// ---- Logout --------------------------------------------------------------

export async function logoutUser(adapter: FetchAdapter, token: string): Promise<ApiResult> {
  const res = await adapter("/auth/logout", {
    method: "POST",
    headers: authHeader(token),
  });
  return { status: res.status, body: await readBody(res) };
}

// ---- Profile (GET / PATCH) -----------------------------------------------

export async function getMe(adapter: FetchAdapter, token: string): Promise<ApiResult> {
  const res = await adapter("/auth/me", {
    method: "GET",
    headers: authHeader(token),
  });
  return { status: res.status, body: await readBody(res) };
}

export async function updateMe(
  adapter: FetchAdapter,
  token: string,
  data: Record<string, unknown>,
): Promise<ApiResult> {
  const res = await adapter("/auth/me", {
    method: "PATCH",
    headers: authHeader(token),
    body: JSON.stringify(data),
  });
  return { status: res.status, body: await readBody(res) };
}

// ---- Teams ---------------------------------------------------------------

export async function getTeamMembers(adapter: FetchAdapter, token: string, teamId: string): Promise<ApiResult> {
  const res = await adapter(`/teams/${teamId}/members`, {
    method: "GET",
    headers: authHeader(token),
  });
  return { status: res.status, body: await readBody(res) };
}

// ---- Invitations ---------------------------------------------------------

export async function createInvite(
  adapter: FetchAdapter,
  token: string,
  teamId: string,
  data: { email: string; role?: string },
): Promise<ApiResult> {
  const res = await adapter(`/teams/${teamId}/invites`, {
    method: "POST",
    headers: authHeader(token),
    body: JSON.stringify(data),
  });
  return { status: res.status, body: await readBody(res) };
}

export async function listInvites(adapter: FetchAdapter, token: string, teamId: string): Promise<ApiResult> {
  const res = await adapter(`/teams/${teamId}/invites`, {
    method: "GET",
    headers: authHeader(token),
  });
  return { status: res.status, body: await readBody(res) };
}

export async function validateInvite(adapter: FetchAdapter, inviteToken: string): Promise<ApiResult> {
  const res = await adapter(`/invites/${inviteToken}/validate`, {
    method: "GET",
    headers: JSON_HEADERS,
  });
  return { status: res.status, body: await readBody(res) };
}

export async function registerFromInvite(
  adapter: FetchAdapter,
  inviteToken: string,
  data: { email: string; password: string; name: string },
): Promise<ApiResult> {
  const res = await adapter(`/invites/${inviteToken}/register`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(data),
  });
  return { status: res.status, body: await readBody(res) };
}

export async function acceptInvite(adapter: FetchAdapter, userToken: string, inviteToken: string): Promise<ApiResult> {
  const res = await adapter(`/invites/${inviteToken}/accept`, {
    method: "POST",
    headers: authHeader(userToken),
  });
  return { status: res.status, body: await readBody(res) };
}

export async function revokeInvite(adapter: FetchAdapter, token: string, inviteId: string): Promise<ApiResult> {
  const res = await adapter(`/invites/${inviteId}`, {
    method: "DELETE",
    headers: authHeader(token),
  });
  return { status: res.status, body: await readBody(res) };
}

// ---- Email verification via HTTP -----------------------------------------

export async function verifyEmailViaHttp(adapter: FetchAdapter, token: string): Promise<ApiResult> {
  const res = await adapter(`/auth/verify-email?token=${token}`, {
    method: "POST",
    headers: JSON_HEADERS,
  });
  return { status: res.status, body: await readBody(res) };
}
