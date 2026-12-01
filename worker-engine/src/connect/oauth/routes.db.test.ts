import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { hashPassword } from "@/auth/helpers.ts";
import { hashConnectToken } from "../tokens.ts";
import { createOAuthRoutes } from "./routes.ts";

const DB_REACHABLE = await isDbReachable();
const ORIGIN = "https://studio.example";
const REDIRECT = "http://127.0.0.1:33418";
const VERIFIER = "v".repeat(43);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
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
  now = Date.now();

  async incr(key: string) {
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

async function fixture() {
  const pool = await getTestPool();
  const redis = new FakeRedis();
  const nonce = randomUUID();
  const clientId = `dcr_${nonce}`;
  const user = await pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, name, email_verified)
     VALUES ($1, $2, 'OAuth lifecycle', TRUE) RETURNING id`,
    [`connect-oauth-${nonce}@example.test`, await hashPassword("test-password")],
  );
  const userId = user.rows[0]?.id;
  if (!userId) throw new Error("OAuth fixture did not create a user");
  await pool.query(
    "INSERT INTO connect_oauth_clients (client_id, client_name, redirect_uris) VALUES ($1, 'VS Code', $2::jsonb)",
    [clientId, JSON.stringify([REDIRECT])],
  );
  const ctx: AuthContext = {
    userId,
    email: `connect-oauth-${nonce}@example.test`,
    name: "OAuth lifecycle",
    userRole: "user",
    sessionToken: `session-${nonce}`,
    teamId: null,
    teamName: null,
    teamRole: null,
  };
  const routes = createOAuthRoutes({ pool, redis: redis as unknown as Redis });
  return {
    pool,
    redis,
    routes,
    userId,
    clientId,
    ctx,
    async cleanup() {
      await pool.query("DELETE FROM users WHERE id=$1", [userId]);
      await pool.query("DELETE FROM connect_oauth_clients WHERE client_id=$1", [clientId]);
    },
  };
}

async function authorize(f: Awaited<ReturnType<typeof fixture>>): Promise<{ code: string; grantId: string }> {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: f.clientId,
    redirect_uri: REDIRECT,
    scope: "read chat",
    state: randomUUID(),
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
  });
  const context = await f.routes.authorizeContext(
    new Request(`${ORIGIN}/connect/oauth/authorize-context?${query}`),
    f.ctx,
  );
  expect(context.status).toBe(200);
  const nonce = ((await context.json()) as { nonce: string }).nonce;
  const consent = await f.routes.consent(
    new Request(`${ORIGIN}/connect/oauth/consent`, {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ nonce, approved: true, scopes: ["read", "chat"] }),
    }),
    f.ctx,
  );
  const consentBody = (await consent.json()) as { redirect_to?: string };
  const code = new URL(consentBody.redirect_to ?? ORIGIN).searchParams.get("code");
  if (!code) throw new Error("OAuth fixture did not receive an authorization code");
  const grant = await f.pool.query<{ id: string; label: string }>(
    "SELECT id, label FROM connect_grants WHERE user_id=$1 AND client_id=$2 ORDER BY created_at DESC LIMIT 1",
    [f.userId, f.clientId],
  );
  const grantId = grant.rows[0]?.id;
  if (!grantId) throw new Error("OAuth fixture did not create a grant");
  // Connected agents and the "Started from" badge show this label, so it must be the client's name.
  expect(grant.rows[0]?.label).toBe("VS Code");
  return { code, grantId };
}

function tokenRequest(values: Record<string, string>) {
  return new Request(`${ORIGIN}/connect/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(values),
  });
}

async function exchange(f: Awaited<ReturnType<typeof fixture>>, code: string, overrides: Record<string, string> = {}) {
  return await f.routes.token(
    tokenRequest({
      grant_type: "authorization_code",
      code,
      client_id: f.clientId,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
      ...overrides,
    }),
  );
}

describe("connect OAuth lifecycle against PostgreSQL", () => {
  test.skipIf(!DB_REACHABLE)(
    "enforces code expiry, PKCE, target binding, single use, and replay revocation",
    async () => {
      const f = await fixture();
      try {
        const expired = await authorize(f);
        f.redis.advance(60_001);
        expect((await exchange(f, expired.code)).status).toBe(400);

        const wrongVerifier = await authorize(f);
        expect((await exchange(f, wrongVerifier.code, { code_verifier: "x".repeat(43) })).status).toBe(400);
        expect((await exchange(f, wrongVerifier.code)).status).toBe(400);

        const wrongResource = await authorize(f);
        const targetError = await exchange(f, wrongResource.code, { resource: "https://evil.example/mcp" });
        expect(await targetError.json()).toMatchObject({ error: "invalid_target" });
        expect((await exchange(f, wrongResource.code)).status).toBe(200);

        const replayed = await authorize(f);
        const issued = await exchange(f, replayed.code);
        expect(issued.status).toBe(200);
        const issuedBody = (await issued.json()) as { access_token: string };
        expect((await exchange(f, replayed.code)).status).toBe(400);
        const revoked = await f.pool.query<{ revoked_at: string | null }>(
          "SELECT revoked_at FROM connect_grants WHERE id=$1",
          [replayed.grantId],
        );
        expect(revoked.rows[0]?.revoked_at).not.toBeNull();
        expect(
          (
            await f.pool.query(
              `SELECT 1 FROM connect_tokens t JOIN connect_grants g ON g.id=t.grant_id
             WHERE t.token_hash=$1 AND g.revoked_at IS NOT NULL`,
              [hashConnectToken(issuedBody.access_token)],
            )
          ).rowCount,
        ).toBe(1);
      } finally {
        await f.cleanup();
      }
    },
  );

  test.skipIf(!DB_REACHABLE)(
    "rotates refresh tokens, tolerates one grace retry, and revokes reuse outside grace",
    async () => {
      const f = await fixture();
      try {
        const authorized = await authorize(f);
        const issued = await exchange(f, authorized.code);
        const original = (await issued.json()) as { refresh_token: string };
        const stale = `awat_${"s".repeat(43)}`;
        await f.pool.query(
          `INSERT INTO connect_tokens (grant_id, kind, token_hash, last4, expires_at)
         VALUES ($1, 'access', $2, 'ssss', now()-interval '2 days')`,
          [authorized.grantId, hashConnectToken(stale)],
        );
        const refresh = (token: string) =>
          f.routes.token(tokenRequest({ grant_type: "refresh_token", refresh_token: token, client_id: f.clientId }));

        const expiredTokenAuthorized = await authorize(f);
        const expiredTokenIssued = await exchange(f, expiredTokenAuthorized.code);
        const expiredTokenPair = (await expiredTokenIssued.json()) as { refresh_token: string };
        await f.pool.query("UPDATE connect_tokens SET expires_at=now()-interval '1 second' WHERE token_hash=$1", [
          hashConnectToken(expiredTokenPair.refresh_token),
        ]);
        expect(await (await refresh(expiredTokenPair.refresh_token)).json()).toMatchObject({ error: "invalid_grant" });

        const r0ToR1 = await refresh(original.refresh_token);
        expect(r0ToR1.status).toBe(200);
        expect(
          (await f.pool.query("SELECT 1 FROM connect_tokens WHERE token_hash=$1", [hashConnectToken(stale)])).rowCount,
        ).toBe(0);
        const r1 = (await r0ToR1.json()) as { access_token: string; refresh_token: string };
        const r1ToR2 = await refresh(r1.refresh_token);
        expect(r1ToR2.status).toBe(200);
        const r2 = (await r1ToR2.json()) as { access_token: string; refresh_token: string };
        expect(r2.access_token).not.toBe(r1.access_token);
        expect(r2.refresh_token).not.toBe(r1.refresh_token);

        const retryR1 = await refresh(r1.refresh_token);
        expect(retryR1.status).toBe(200);
        const consumedR2 = await f.pool.query<{ consumed_at: string | null }>(
          "SELECT consumed_at FROM connect_tokens WHERE token_hash=$1",
          [hashConnectToken(r2.refresh_token)],
        );
        expect(consumedR2.rows[0]?.consumed_at).not.toBeNull();
        const graceGrant = await f.pool.query<{ revoked_at: string | null }>(
          "SELECT revoked_at FROM connect_grants WHERE id=$1",
          [authorized.grantId],
        );
        expect(graceGrant.rows[0]?.revoked_at).toBeNull();

        await f.pool.query("UPDATE connect_tokens SET consumed_at=now()-interval '61 seconds' WHERE token_hash=$1", [
          hashConnectToken(r1.refresh_token),
        ]);
        const outsideGrace = await refresh(r1.refresh_token);
        expect(await outsideGrace.json()).toMatchObject({ error: "invalid_grant" });
        const grant = await f.pool.query<{ revoked_at: string | null }>(
          "SELECT revoked_at FROM connect_grants WHERE id=$1",
          [authorized.grantId],
        );
        expect(grant.rows[0]?.revoked_at).not.toBeNull();

        const concurrentAuthorized = await authorize(f);
        const concurrentIssued = await exchange(f, concurrentAuthorized.code);
        const concurrentOriginal = (await concurrentIssued.json()) as { refresh_token: string };
        const concurrentResponses = await Promise.all([
          refresh(concurrentOriginal.refresh_token),
          refresh(concurrentOriginal.refresh_token),
        ]);
        expect(concurrentResponses.map(({ status }) => status)).toEqual([200, 200]);
        const concurrentRefreshes = await Promise.all(
          concurrentResponses.map(
            async (response) => ((await response.json()) as { refresh_token: string }).refresh_token,
          ),
        );
        const liveRefreshes = await f.pool.query<{ consumed_at: string | null }>(
          "SELECT consumed_at FROM connect_tokens WHERE token_hash=ANY($1::text[])",
          [concurrentRefreshes.map(hashConnectToken)],
        );
        expect(liveRefreshes.rows.filter(({ consumed_at }) => consumed_at === null)).toHaveLength(1);
      } finally {
        await f.cleanup();
      }
    },
  );

  test.skipIf(!DB_REACHABLE)(
    "revokes access and refresh credentials while unknown tokens remain RFC 7009 success",
    async () => {
      const f = await fixture();
      try {
        for (const kind of ["access_token", "refresh_token"] as const) {
          const authorized = await authorize(f);
          const issued = await exchange(f, authorized.code);
          const pair = (await issued.json()) as { access_token: string; refresh_token: string };
          const response = await f.routes.revoke(
            tokenRequest({
              token: pair[kind],
              token_type_hint: kind === "access_token" ? "access_token" : "refresh_token",
            }),
          );
          expect(response.status).toBe(200);
          expect(
            (
              await f.pool.query<{ revoked_at: string | null }>("SELECT revoked_at FROM connect_grants WHERE id=$1", [
                authorized.grantId,
              ])
            ).rows[0]?.revoked_at,
          ).not.toBeNull();
        }
        expect((await f.routes.revoke(tokenRequest({ token: "unknown-token" }))).status).toBe(200);
      } finally {
        await f.cleanup();
      }
    },
  );
});
