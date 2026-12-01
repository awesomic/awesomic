import { guardLegacyTaskRoute } from "./legacy-task-route-guard.ts";
/**
 * Auth middleware.
 * Validates Bearer token against sessions table and injects user context.
 */

import { isCanaryEmail } from "@/auth/canary.ts";
import { hasConnectTokenPrefix } from "@/connect/tokens.ts";
import type { PgPool } from "@/db/pool.ts";
import { setSentryRequestUser } from "@/monitoring/sentry.ts";
import { UnauthorizedError } from "@/shared/errors.ts";
import { buildSessionCookie, extractSessionCookieToken, hasSessionCookieOutput } from "../auth-cookies.ts";
import { markResourceTeamResolver, resolvesResourceTeam } from "./project-access.ts";
import { SESSION_LIFETIME_MS, SESSION_REFRESH_THRESHOLD_MS } from "./session-refresh.ts";
import { recordUserActivity } from "./user-activity.ts";

export interface AuthContext {
  userId: string;
  email: string;
  name: string;
  avatarUrl?: string | null;
  userRole: string;
  sessionToken: string;
  teamId: string | null;
  teamName: string | null;
  teamRole: string | null;
  impersonatedByUserId?: string | null;
  /** The release-QA canary user (`CANARY_USER_EMAIL`): never slides, fenced by `refuseCanary`. */
  isCanary?: boolean;
}

export type AuthHandler = (req: Request, ctx: AuthContext) => Promise<Response>;

type SessionTokenSource = "bearer" | "query" | "cookie";

interface SessionTokenCandidate {
  token: string;
  source: SessionTokenSource;
}

/**
 * Extract auth token candidates from the request, highest-precedence first.
 * `withAuth` tries every candidate in order, so the pre-auth mutation limiter
 * charges each of them — see `sessionRateLimitKeys`.
 */
export function extractBearerTokenCandidates(req: Request): SessionTokenCandidate[] {
  const candidates: SessionTokenCandidate[] = [];

  // 1. Try Authorization header first
  const authHeader = req.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    const token = authHeader.slice("Bearer ".length).trim();
    if (token) candidates.push({ token, source: "bearer" });
  }

  // 2. ?access_token=... query param — required by browser EventSource, which
  // cannot set Authorization headers. Accepted on every withAuth-wrapped
  // route (not gated to SSE in code); restrict use to SSE callers by
  // convention. URLs carrying this param MUST be redacted before logging —
  // see `redactUrlSecrets` in error-handler.ts.
  try {
    const token = new URL(req.url).searchParams.get("access_token");
    if (token) candidates.push({ token, source: "query" });
  } catch {
    /* malformed URL — fall through to anonymous */
  }

  // 3. Fall back to httpOnly cookie. This comes after the explicit bearer
  // query so admin chat/file URLs can override a stale browser cookie.
  const cookieToken = extractSessionCookieToken(req);
  if (cookieToken) candidates.push({ token: cookieToken, source: "cookie" });

  return candidates.filter(
    (candidate, index) => candidates.findIndex(({ token }) => token === candidate.token) === index,
  );
}

/** Context used when auth is optional and no token is provided. */
const ANONYMOUS_CONTEXT: AuthContext = {
  userId: "",
  email: "",
  name: "",
  avatarUrl: null,
  userRole: "user",
  sessionToken: "",
  teamId: null,
  teamName: null,
  teamRole: null,
} as const;

interface SessionRow {
  user_id: string;
  email: string;
  name: string;
  user_role: string;
  avatar_url: string | null;
  team_id: string | null;
  team_name: string | null;
  team_role: string | null;
  impersonated_by_user_id: string | null;
  refresh_eligible: boolean;
}

interface RefreshedSessionRow {
  id: string;
}

function buildAuthContext(token: string, row: SessionRow): AuthContext {
  return {
    userId: row.user_id,
    email: row.email,
    name: row.name ?? "",
    avatarUrl: row.avatar_url,
    userRole: row.user_role,
    sessionToken: token,
    teamId: row.team_id,
    teamName: row.team_name,
    teamRole: row.team_role,
    impersonatedByUserId: row.impersonated_by_user_id ?? null,
    isCanary: isCanaryEmail(row.email),
  };
}

function querySessionRow(pool: PgPool, token: string) {
  return pool.query<SessionRow>(
    `SELECT
      u.id AS user_id,
      u.email,
      u.name,
      u.avatar_url,
      u.role AS user_role,
      tm.team_id,
      t.name AS team_name,
      tm.role AS team_role,
      s.impersonated_by_user_id,
      s.expires_at <= NOW() + ($2::bigint * INTERVAL '1 millisecond') AS refresh_eligible
    FROM sessions s
    JOIN users u ON s.user_id = u.id
    LEFT JOIN memberships tm ON u.id = tm.user_id AND tm.team_id = u.team_id
    LEFT JOIN teams t ON tm.team_id = t.id
    WHERE s.token = $1 AND s.expires_at > NOW() AND u.disabled = FALSE`,
    [token, SESSION_REFRESH_THRESHOLD_MS],
  );
}

/**
 * Re-resolves an already-authenticated context from its session token so a
 * long-lived request (an SSE stream) can re-check access against the user's
 * current team, role and session. Null when the session expired, was revoked,
 * or the user was disabled.
 */
export async function reloadAuthContext(pool: PgPool, token: string): Promise<AuthContext | null> {
  if (!token) return null;
  const row = (await querySessionRow(pool, token)).rows[0];
  return row ? buildAuthContext(token, row) : null;
}

/**
 * Create the auth middleware factory bound to a connection pool.
 * Returns `withAuth` which wraps authenticated route handlers.
 */
export function createAuthMiddleware(pool: PgPool) {
  /**
   * Wrap a handler that requires authentication.
   * Extracts Bearer token, validates session, injects AuthContext.
   * Return signature matches `(req: Request) => Promise<Response>` for withErrorHandler.
   */
  function withAuth(handler: AuthHandler): (req: Request) => Promise<Response> {
    const wrapped = async (req: Request): Promise<Response> => {
      const tokens = extractBearerTokenCandidates(req);
      if (tokens.some(({ token }) => hasConnectTokenPrefix(token))) {
        throw new UnauthorizedError("Connect bearer tokens are only valid on /mcp");
      }
      if (tokens.length === 0) {
        throw new UnauthorizedError("Authentication required");
      }

      const result = await findSessionForTokenCandidates(pool, tokens);
      const row = result.row;
      if (!row) {
        throw new UnauthorizedError("Invalid or expired session");
      }

      const ctx = buildAuthContext(result.token, row);
      setSentryRequestUser(ctx.userId);
      recordUserActivity(pool, ctx);
      await guardLegacyTaskRoute(pool, req, ctx);
      const response = await handler(req, ctx);
      const refreshed = result.refreshEligible && !ctx.isCanary && (await refreshSession(pool, result.token));
      if (shouldIssueSessionCookie(req, result, refreshed) && !hasSessionCookieOutput(response.headers)) {
        response.headers.append("Set-Cookie", buildSessionCookie(req, result.token));
      }
      return response;
    };
    // Propagates the resource-team marker outward, like `withErrorHandler`.
    // A route that calls `withProjectAccess` from inside its body marks the
    // wrapper it builds; this is on the path the dispatcher is handed, so
    // without it the marker never reaches the entry and the pre-handler plan
    // guard falls back to the caller's team.
    if (resolvesResourceTeam(handler)) markResourceTeamResolver(wrapped);
    return wrapped;
  }

  async function findSessionForTokenCandidates(
    pool: PgPool,
    candidates: SessionTokenCandidate[],
  ): Promise<{
    token: string;
    row: SessionRow | null;
    source: SessionTokenSource | null;
    refreshEligible: boolean;
  }> {
    for (const candidate of candidates) {
      const result = await querySessionRow(pool, candidate.token);

      const row = result.rows[0];
      if (!row) continue;

      return { token: candidate.token, row, source: candidate.source, refreshEligible: row.refresh_eligible };
    }
    return { token: candidates[0]?.token ?? "", row: null, source: null, refreshEligible: false };
  }

  async function refreshSession(pool: PgPool, token: string): Promise<boolean> {
    const refreshed = await pool.query<RefreshedSessionRow>(
      `UPDATE sessions
       SET expires_at = NOW() + ($2::bigint * INTERVAL '1 millisecond')
       WHERE token = $1
         AND expires_at > NOW()
       RETURNING id`,
      [token, SESSION_LIFETIME_MS],
    );
    return !!refreshed.rows[0];
  }

  /**
   * Optional auth — passes through without context if no token provided.
   * Used when REQUIRE_AUTH is false for backward compatibility.
   */
  function withOptionalAuth(handler: AuthHandler): (req: Request) => Promise<Response> {
    return async (req: Request): Promise<Response> => {
      const tokens = extractBearerTokenCandidates(req);
      if (tokens.some(({ token }) => hasConnectTokenPrefix(token))) {
        throw new UnauthorizedError("Connect bearer tokens are only valid on /mcp");
      }
      if (tokens.length === 0) {
        setSentryRequestUser(null);
        await guardLegacyTaskRoute(pool, req, ANONYMOUS_CONTEXT);
        return handler(req, ANONYMOUS_CONTEXT);
      }

      // A stale/expired token degrades to anonymous here, never 401.
      const result = await findSessionForTokenCandidates(pool, tokens);
      const ctx = result.row ? buildAuthContext(result.token, result.row) : ANONYMOUS_CONTEXT;
      setSentryRequestUser(ctx.userId);
      if (result.row) recordUserActivity(pool, ctx);
      await guardLegacyTaskRoute(pool, req, ctx);
      const response = await handler(req, ctx);
      if (result.row) {
        const refreshed = result.refreshEligible && !ctx.isCanary && (await refreshSession(pool, result.token));
        if (shouldIssueSessionCookie(req, result, refreshed) && !hasSessionCookieOutput(response.headers)) {
          response.headers.append("Set-Cookie", buildSessionCookie(req, result.token));
        }
      }
      return response;
    };
  }

  /**
   * Browser-native requests — `<img>`, top-level navigations, downloads — can
   * only carry the httpOnly session cookie, while app fetches authenticate with
   * the localStorage bearer token. A bearer-authenticated session must
   * therefore keep the cookie established: heal it when the request carries no
   * matching cookie, and slide its Max-Age alongside a session refresh. Query
   * tokens stay non-persistent so an admin file/chat URL never rewrites the
   * browser's own session.
   */
  function shouldIssueSessionCookie(
    req: Request,
    result: { source: SessionTokenSource | null; token: string },
    refreshed: boolean,
  ): boolean {
    if (result.source === "cookie") return refreshed;
    if (result.source === "bearer") return refreshed || extractSessionCookieToken(req) !== result.token;
    return false;
  }

  return { withAuth, withOptionalAuth };
}
