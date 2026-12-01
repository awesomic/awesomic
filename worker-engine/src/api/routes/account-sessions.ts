/**
 * Settings › Account › Devices: the signed-in person's own sessions on this instance.
 *
 * GET    /auth/sessions                     auth   list, newest first, `current` marks the caller's
 * DELETE /auth/sessions/:id                 auth   sign one other device out
 * POST   /auth/sessions/sign-out-others     auth   sign every other device out
 *
 * Every query is scoped to the caller (`user_id = $1`) and to live sessions. Impersonation
 * sessions belong to an admin acting as the user, not to the user's devices: they are never
 * listed or revoked here, and an impersonated caller is refused. Tokens never leave the
 * database; `current` is computed in SQL. A revoked device's open SSE streams close on their
 * next access revalidation (`sse-access-revalidation.ts`). Its browser and app push stop too:
 * both are bound to the session (`push_subscriptions` / `native_push_tokens.session_id`, ON
 * DELETE CASCADE).
 */

import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { ForbiddenError, NotFoundError, WorkerError } from "@/shared/errors.ts";
import { isValidUUID } from "@/shared/validation.ts";

export const ACCOUNT_SESSIONS_PATHS = {
  list: "/auth/sessions",
  // `:id` is unconstrained so the route pattern stays simple; the handler 404s a non-UUID id.
  session: "/auth/sessions/:id",
  signOutOthers: "/auth/sessions/sign-out-others",
} as const;

/** The refusal code for revoking the caller's own session (that is Log out). Mirrored by the UI. */
export const SESSION_IS_CURRENT_CODE = "SESSION_IS_CURRENT";

interface SessionRow {
  id: string;
  device_label: string | null;
  created_at: Date;
  current: boolean;
}

function refuseImpersonation(ctx: AuthContext): void {
  if (ctx.impersonatedByUserId) {
    throw new ForbiddenError("Devices are not available while impersonating");
  }
}

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

/** The `:id` of `/auth/sessions/:id` (the third path segment), when it is a UUID. */
function pathId(req: Request): string | null {
  const id = new URL(req.url).pathname.split("/").filter(Boolean)[2] ?? "";
  return isValidUUID(id) ? id : null;
}

export function createAccountSessionHandlers(pool: PgPool) {
  /** GET /auth/sessions */
  async function listSessions(_req: Request, ctx: AuthContext): Promise<Response> {
    refuseImpersonation(ctx);
    const result = await pool.query<SessionRow>(
      `SELECT id, device_label, created_at, token = $2 AS current
         FROM sessions
        WHERE user_id = $1 AND expires_at > now() AND impersonated_by_user_id IS NULL
        ORDER BY created_at DESC, id DESC`,
      [ctx.userId, ctx.sessionToken],
    );
    return noStore(
      jsonResponse({
        sessions: result.rows.map((row) => ({
          id: row.id,
          device_label: row.device_label,
          created_at: row.created_at,
          current: row.current,
        })),
      }),
    );
  }

  /** DELETE /auth/sessions/:id */
  async function revokeSession(req: Request, ctx: AuthContext): Promise<Response> {
    refuseImpersonation(ctx);
    const sessionId = pathId(req);
    if (!sessionId) throw new NotFoundError("Session", "unknown");
    const target = await pool.query<{ current: boolean }>(
      `SELECT token = $3 AS current
         FROM sessions
        WHERE id = $1 AND user_id = $2 AND expires_at > now() AND impersonated_by_user_id IS NULL`,
      [sessionId, ctx.userId, ctx.sessionToken],
    );
    const row = target.rows[0];
    if (!row) throw new NotFoundError("Session", sessionId);
    if (row.current) {
      throw new WorkerError("This is the device you are using. Use Log out instead.", SESSION_IS_CURRENT_CODE, 400);
    }
    // The token guard keeps the delete from ever taking the caller's own session.
    await pool.query(
      `DELETE FROM sessions
        WHERE id = $1 AND user_id = $2 AND token <> $3 AND impersonated_by_user_id IS NULL`,
      [sessionId, ctx.userId, ctx.sessionToken],
    );
    // Its session-bound app push token went with it (cascade). A token saved before tokens
    // carried a session (migration 378) could be that device's, so those go too; the
    // caller's own app re-registers its token, with its session, on its next launch.
    await pool.query("DELETE FROM native_push_tokens WHERE user_id = $1 AND session_id IS NULL", [ctx.userId]);
    return noStore(jsonResponse({ revoked: true }));
  }

  /** POST /auth/sessions/sign-out-others */
  async function signOutOtherSessions(_req: Request, ctx: AuthContext): Promise<Response> {
    refuseImpersonation(ctx);
    const result = await pool.query(
      `DELETE FROM sessions
        WHERE user_id = $1 AND token <> $2 AND expires_at > now() AND impersonated_by_user_id IS NULL`,
      [ctx.userId, ctx.sessionToken],
    );
    // Session-bound app push tokens went with their sessions (cascade). Tokens saved before
    // tokens carried a session (migration 378) cannot be attributed to a device, so they go
    // too; the caller's own app re-registers its token, with its session, on its next launch.
    await pool.query("DELETE FROM native_push_tokens WHERE user_id = $1 AND session_id IS NULL", [ctx.userId]);
    return noStore(jsonResponse({ revoked: result.rowCount ?? 0 }));
  }

  return { listSessions, revokeSession, signOutOtherSessions };
}

/** The handlers wrapped for the route table, as the route-scope names `server-route-sign-in-entries.ts` reads. */
export function createAccountSessionRoutes(
  pool: PgPool,
  wrap: {
    withErrorHandler: (handler: (req: Request) => Promise<Response>) => (req: Request) => Promise<Response>;
    withAuth: (handler: AuthHandler) => (req: Request) => Promise<Response>;
  },
) {
  const h = createAccountSessionHandlers(pool);
  const { withErrorHandler, withAuth } = wrap;
  return {
    wrappedAccountSessionsList: withErrorHandler(withAuth(h.listSessions)),
    wrappedAccountSessionsRevoke: withErrorHandler(withAuth(h.revokeSession)),
    wrappedAccountSessionsSignOutOthers: withErrorHandler(withAuth(h.signOutOtherSessions)),
  };
}
