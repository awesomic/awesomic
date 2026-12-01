/**
 * Figma OAuth 2.0 (Authorization Code grant with PKCE) — per-user tokens.
 *
 *   GET    /api/integrations/figma/oauth/start
 *       Authenticated. Generates a PKCE code_verifier + S256 code_challenge,
 *       stores `state → { userId, verifier, redirect }` in Redis for 10 min,
 *       302-redirects the browser to Figma's authorize URL.
 *
 *   GET    /api/integrations/figma/oauth/callback?code&state
 *       Authenticated. Figma sends the browser here as a top-level GET, so
 *       the SameSite=Lax session cookie that authenticated /start comes
 *       along. The single-use Redis state must belong to the signed-in
 *       user; the verifier binds the request to the original PKCE
 *       handshake. On success: encrypts both tokens, upserts
 *       `figma_oauth_tokens`, 302-redirects back to the UI with
 *       `?figma=connected`.
 *
 *   GET    /api/integrations/figma/oauth
 *       Authenticated. Returns `{ connected, figma_user_handle?,
 *       expires_at? }` for the current user.
 *
 *   DELETE /api/integrations/figma/oauth
 *       Authenticated. Deletes the current user's token row.
 *
 * Token resolution order at agent-spawn time (figma-token-resolver.ts):
 *   1. Project's Figma Tool connection from Apps
 *   2. Current user's OAuth row → fresh access_token (refresh if near expiry)
 *   3. No token — tools surface the missing connection
 *
 * Figma OAuth quirks encoded here:
 *   - `expires_in` from Figma's response is the source of truth — observed
 *     between 24h and 90d depending on account tier; do not hardcode.
 *   - Refresh-token rotation is inconsistent across calls; persist whatever
 *     Figma returns (new or repeated string).
 *   - Granular scopes (`file_content:read`, `file_metadata:read`,
 *     `library_content:read`, `library_assets:read`,
 *     `file_dev_resources:read`, `current_user:read`) — the legacy
 *     `files:read` is deprecated.
 */

import { createHash, randomBytes } from "node:crypto";
import type Redis from "ioredis";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse } from "@/api/utils.ts";
import { accountWriteEligibleUserSql } from "@/db/account-write-eligibility.ts";
import type { PgPool } from "@/db/pool.ts";
import { formatFigmaOAuthAuthorizeScopes, parseFigmaOAuthScopes } from "@/integrations/figma-oauth-scopes.ts";
import { decryptSecret, encryptSecret, isSecretCryptoConfigured } from "@/lib/secret-crypto.ts";
import { ForbiddenError, ValidationError } from "@/shared/errors.ts";

const FIGMA_AUTHORIZE_URL = "https://www.figma.com/oauth";
const FIGMA_TOKEN_URL = "https://api.figma.com/v1/oauth/token";
const FIGMA_ME_URL = "https://api.figma.com/v1/me";
const STATE_TTL_SECONDS = 10 * 60;

interface OAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

function loadOAuthConfig(): OAuthConfig | null {
  const clientId = process.env.FIGMA_OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.FIGMA_OAUTH_CLIENT_SECRET?.trim();
  const redirectUri = process.env.FIGMA_OAUTH_REDIRECT_URI?.trim();
  if (!clientId || !clientSecret || !redirectUri) return null;
  return { clientId, clientSecret, redirectUri };
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function generatePkcePair(): { verifier: string; challenge: string } {
  // 32 random bytes → 43-char base64url string (RFC 7636 §4.1: verifier 43-128
  // chars from the [A-Z a-z 0-9 - . _ ~] alphabet).
  const verifier = base64UrlEncode(randomBytes(32));
  const challenge = base64UrlEncode(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

interface StateRecord {
  user_id: string;
  verifier: string;
  ui_return_path: string;
}

function stateKey(state: string): string {
  return `figma:oauth:state:${state}`;
}

function uiReturnUrl(ctx: { ui_return_path: string }, queryAppend: Record<string, string>): string {
  // Build an absolute URL the browser can follow. Defaults to the
  // Integrations tab; `?figma=connected|failed` lets the UI surface a toast.
  const base = (process.env.UI_BASE_URL ?? "http://localhost:5229").replace(/\/$/, "");
  const path = ctx.ui_return_path.startsWith("/") ? ctx.ui_return_path : `/${ctx.ui_return_path}`;
  const url = new URL(`${base}${path}`);
  for (const [k, v] of Object.entries(queryAppend)) url.searchParams.set(k, v);
  return url.toString();
}

interface OAuthDeps {
  pool: PgPool;
  redis: Redis;
}

export function createFigmaOAuthRoutes({ pool, redis }: OAuthDeps) {
  // ── GET /api/integrations/figma/oauth/start ────────────────────────
  async function startOAuth(req: Request, ctx: AuthContext): Promise<Response> {
    if (!ctx.userId) throw new ForbiddenError("authentication required");
    const cfg = loadOAuthConfig();
    if (!cfg) {
      return jsonResponse(
        {
          error: "oauth_not_configured",
          message:
            "FIGMA_OAUTH_CLIENT_ID / FIGMA_OAUTH_CLIENT_SECRET / FIGMA_OAUTH_REDIRECT_URI must be set on the worker.",
        },
        503,
      );
    }
    if (!isSecretCryptoConfigured()) {
      return jsonResponse(
        {
          error: "encryption_not_configured",
          message: "FIGMA_PAT_ENC_KEY is not set on the worker; refusing to store OAuth tokens in plaintext.",
        },
        503,
      );
    }

    const url = new URL(req.url);
    const requestedReturn = url.searchParams.get("return_to")?.trim() ?? "/team-settings";
    // Only allow same-origin paths back to UI — never an absolute URL the
    // user could have planted in the link.
    const safeReturn =
      requestedReturn.startsWith("/") && !requestedReturn.startsWith("//") ? requestedReturn : "/team-settings";

    const state = base64UrlEncode(randomBytes(24));
    const { verifier, challenge } = generatePkcePair();
    const stateRecord: StateRecord = {
      user_id: ctx.userId,
      verifier,
      ui_return_path: safeReturn,
    };
    await redis.set(stateKey(state), JSON.stringify(stateRecord), "EX", STATE_TTL_SECONDS);

    const authorizeUrl = new URL(FIGMA_AUTHORIZE_URL);
    authorizeUrl.searchParams.set("client_id", cfg.clientId);
    authorizeUrl.searchParams.set("redirect_uri", cfg.redirectUri);
    // Figma's OAuth authorize endpoint expects COMMA-separated scopes,
    // not the OAuth 2.0 standard space-separated form. Tested in San Diego
    // colleague's working integration (figma-scopes.ts). Some OAuth flows
    // accept either; Figma's silent file-API 403 with space-separation
    // suggests this is the gate.
    authorizeUrl.searchParams.set("scope", formatFigmaOAuthAuthorizeScopes());
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("code_challenge", challenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");

    return Response.redirect(authorizeUrl.toString(), 302);
  }

  // ── GET /api/integrations/figma/oauth/callback ─────────────────────
  // Figma → the person's browser → this route, with their Studio session. The
  // state must belong to the signed-in user, so a connect link someone else
  // started cannot attach the victim's Figma account to the starter's account.
  async function oauthCallback(req: Request, ctx: AuthContext): Promise<Response> {
    const cfg = loadOAuthConfig();
    if (!cfg) {
      return jsonResponse({ error: "oauth_not_configured" }, 503);
    }
    const url = new URL(req.url);
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const figmaErr = url.searchParams.get("error");
    if (figmaErr) {
      return Response.redirect(
        uiReturnUrl({ ui_return_path: "/team-settings" }, { figma: "failed", reason: figmaErr.slice(0, 50) }),
        302,
      );
    }
    if (!code || !state) {
      throw new ValidationError("Missing code or state");
    }

    // Consume the callback ticket atomically. A GET followed by DEL allows two
    // concurrent callbacks to exchange the same authorization code.
    const raw = await redis.getdel(stateKey(state));
    if (!raw) {
      // Either expired (>10 min) or never existed (forged). Refuse.
      return Response.redirect(
        uiReturnUrl({ ui_return_path: "/team-settings" }, { figma: "failed", reason: "state_expired" }),
        302,
      );
    }
    const stateRecord = JSON.parse(raw) as StateRecord;
    if (stateRecord.user_id !== ctx.userId) {
      console.warn("[figma-oauth] OAuth state belongs to another user");
      return Response.redirect(
        uiReturnUrl({ ui_return_path: "/team-settings" }, { figma: "failed", reason: "state_mismatch" }),
        302,
      );
    }

    // Token exchange. Figma expects `application/x-www-form-urlencoded`.
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: stateRecord.verifier,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: cfg.redirectUri,
    });
    const tokenRes = await fetch(FIGMA_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body,
      // 15s ceiling — a stalled Figma token endpoint would otherwise hold the
      // OAuth callback request open until the proxy's idleTimeout (255s).
      signal: AbortSignal.timeout(15_000),
    });
    if (!tokenRes.ok) {
      // Never log the raw response body: a failed token exchange can still
      // echo back the client_secret or a partial/invalid token, and this
      // console.warn is captured into Sentry Issues by captureConsoleIntegration.
      const bodyLength = (await tokenRes.text().catch(() => "")).length;
      console.warn(`[figma-oauth] token exchange failed status=${tokenRes.status} bodyLength=${bodyLength}`);
      return Response.redirect(uiReturnUrl(stateRecord, { figma: "failed", reason: `token_${tokenRes.status}` }), 302);
    }
    const tokenJson = (await tokenRes.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      user_id?: string;
      scope?: string;
      token_type?: string;
    };
    if (!tokenJson.access_token || !tokenJson.refresh_token || typeof tokenJson.expires_in !== "number") {
      // Redacted shape only — never serialize tokenJson. Figma can legitimately
      // omit refresh_token while returning a live access_token, so logging the
      // whole object would leak a usable bearer token into plaintext worker logs
      // (mirrors the safe redaction used on the refresh path below).
      console.warn(
        `[figma-oauth] token response missing required fields: ` +
          `hasAccess=${Boolean(tokenJson.access_token)} ` +
          `hasRefresh=${Boolean(tokenJson.refresh_token)} ` +
          `expiresInType=${typeof tokenJson.expires_in}`,
      );
      return Response.redirect(uiReturnUrl(stateRecord, { figma: "failed", reason: "bad_token_response" }), 302);
    }

    // Pull the Figma user handle for the "Connected as @X" label. Best-
    // effort; absence doesn't fail the connection.
    let figmaHandle: string | null = null;
    let figmaUserId = tokenJson.user_id ?? null;
    try {
      const meRes = await fetch(FIGMA_ME_URL, {
        headers: { Authorization: `Bearer ${tokenJson.access_token}`, Accept: "application/json" },
        // Best-effort handle fetch — cap so an unresponsive Figma doesn't
        // stall the rest of the callback (we already have the access token).
        signal: AbortSignal.timeout(10_000),
      });
      if (meRes.ok) {
        const me = (await meRes.json()) as { id?: string; handle?: string; email?: string };
        if (typeof me.handle === "string") figmaHandle = me.handle;
        if (!figmaUserId && typeof me.id === "string") figmaUserId = me.id;
      }
    } catch {
      // best-effort
    }

    if (!figmaUserId) {
      console.warn("[figma-oauth] could not determine figma_user_id from token or /v1/me");
      return Response.redirect(uiReturnUrl(stateRecord, { figma: "failed", reason: "no_figma_user_id" }), 302);
    }

    const encAccess = encryptSecret(tokenJson.access_token);
    const encRefresh = encryptSecret(tokenJson.refresh_token);
    const expiresAtIso = new Date(Date.now() + tokenJson.expires_in * 1000).toISOString();
    const scopes = parseFigmaOAuthScopes(tokenJson.scope);

    const persisted = await pool.query(
      `INSERT INTO figma_oauth_tokens
         (user_id, access_token, refresh_token, figma_user_id, figma_user_handle, expires_at, scopes)
       SELECT eligible.id, $2, $3, $4, $5, $6, $7
         FROM (${accountWriteEligibleUserSql("$1", "update")}) eligible
       ON CONFLICT (user_id) DO UPDATE
         SET access_token = EXCLUDED.access_token,
             refresh_token = EXCLUDED.refresh_token,
             figma_user_id = EXCLUDED.figma_user_id,
             figma_user_handle = EXCLUDED.figma_user_handle,
             expires_at = EXCLUDED.expires_at,
             scopes = EXCLUDED.scopes,
             updated_at = now()
       RETURNING user_id`,
      [stateRecord.user_id, encAccess, encRefresh, figmaUserId, figmaHandle, expiresAtIso, scopes],
    );

    if (persisted.rowCount === 0) {
      return Response.redirect(uiReturnUrl(stateRecord, { figma: "failed", reason: "account_unavailable" }), 302);
    }

    return Response.redirect(uiReturnUrl(stateRecord, { figma: "connected" }), 302);
  }

  // ── GET /api/integrations/figma/oauth ──────────────────────────────
  async function getOAuthStatus(_req: Request, ctx: AuthContext): Promise<Response> {
    if (!ctx.userId) throw new ForbiddenError("authentication required");
    const r = await pool.query<{
      figma_user_handle: string | null;
      expires_at: Date;
      scopes: string[];
    }>(
      `SELECT figma_user_handle, expires_at, scopes
         FROM figma_oauth_tokens
        WHERE user_id = $1`,
      [ctx.userId],
    );
    const row = r.rows[0];
    if (!row) {
      return jsonResponse({
        connected: false,
        oauth_configured: loadOAuthConfig() !== null,
      });
    }
    return jsonResponse({
      connected: true,
      figma_user_handle: row.figma_user_handle,
      expires_at: row.expires_at,
      scopes: row.scopes,
      oauth_configured: true,
    });
  }

  // ── DELETE /api/integrations/figma/oauth ───────────────────────────
  async function disconnectOAuth(_req: Request, ctx: AuthContext): Promise<Response> {
    if (!ctx.userId) throw new ForbiddenError("authentication required");
    // Figma has no programmatic revocation endpoint — deleting our row is
    // the most we can do. Next spawn resolves no personal token; only a
    // project-level Figma connection in Apps would still apply.
    await pool.query(`DELETE FROM figma_oauth_tokens WHERE user_id = $1`, [ctx.userId]);
    return jsonResponse({ connected: false });
  }

  return { startOAuth, oauthCallback, getOAuthStatus, disconnectOAuth };
}

// ─────────────────────────────────────────────────────────────────────
// Helper used by figma-client.ts at agent-spawn time to resolve a fresh
// access_token for a user (auto-refreshing if expiring soon).
// ─────────────────────────────────────────────────────────────────────

export interface FigmaOAuthTokenSource {
  kind: "oauth";
  accessToken: string;
}

const REFRESH_LEEWAY_MS = 60_000;

export async function getFigmaOAuthAccessToken(pool: PgPool, userId: string): Promise<string | null> {
  const cfg = loadOAuthConfig();
  if (!cfg) return null;
  const r = await pool.query<{
    access_token: string;
    refresh_token: string;
    expires_at: Date;
  }>(
    `SELECT access_token, refresh_token, expires_at
       FROM figma_oauth_tokens
      WHERE user_id = $1`,
    [userId],
  );
  const row = r.rows[0];
  if (!row) return null;

  const expiresMs = new Date(row.expires_at).getTime();
  if (expiresMs - Date.now() > REFRESH_LEEWAY_MS) {
    // Still fresh — decrypt and return.
    try {
      return decryptSecret(row.access_token);
    } catch (err) {
      console.warn(`[figma-oauth] failed to decrypt access token for user=${userId}: ${(err as Error).message}`);
      return null;
    }
  }

  // Refresh path: trade refresh_token for a new pair.
  let refreshPlain: string;
  try {
    refreshPlain = decryptSecret(row.refresh_token);
  } catch (err) {
    console.warn(`[figma-oauth] failed to decrypt refresh token for user=${userId}: ${(err as Error).message}`);
    return null;
  }
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshPlain,
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
  });
  const res = await fetch(FIGMA_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body,
    // Refresh is on the agent-spawn hot path — a stalled Figma must not
    // hang every generation that has an OAuth token configured.
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    // Never log the raw response body: a failed refresh can still echo back
    // the client_secret or a partial/invalid token, and this console.warn is
    // captured into Sentry Issues by captureConsoleIntegration.
    const bodyLength = (await res.text().catch(() => "")).length;
    console.warn(`[figma-oauth] refresh failed user=${userId} status=${res.status} bodyLength=${bodyLength}`);
    return null;
  }
  const json = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
  if (!json.access_token || typeof json.expires_in !== "number") {
    console.warn(`[figma-oauth] refresh response missing required fields user=${userId}`);
    return null;
  }
  const newAccess = json.access_token;
  // Figma sometimes rotates refresh tokens, sometimes echoes the same one.
  // Persist whatever came back so we don't end up with a stale rotation.
  const newRefreshPlain = json.refresh_token ?? refreshPlain;
  const newExpiresAt = new Date(Date.now() + json.expires_in * 1000).toISOString();
  const refreshed = await pool.query(
    `WITH eligible AS MATERIALIZED (
       ${accountWriteEligibleUserSql("$1", "update")}
     )
     UPDATE figma_oauth_tokens token
        SET access_token = $2,
            refresh_token = $3,
            expires_at = $4,
            updated_at = now()
       FROM eligible
      WHERE token.user_id = eligible.id
      RETURNING token.user_id`,
    [userId, encryptSecret(newAccess), encryptSecret(newRefreshPlain), newExpiresAt],
  );
  return refreshed.rowCount === 0 ? null : newAccess;
}
