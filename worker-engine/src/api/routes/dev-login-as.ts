/**
 * Dev-only "log in as any user" route (`GET /dev/login-as/:identifier`).
 *
 * Only a local checkout that opts in exposes it: `isLocalDevAuthShortcutsEnabled`
 * needs the explicit `LOCAL_DEV_AUTH_SHORTCUTS=true` that `scripts/setup-worktree.sh`
 * writes, and refuses `NODE_ENV=production` even then. Without it the route is
 * not registered, and the handler itself answers 404 as a second, independent lock.
 */
import { isLocalDevAuthShortcutsEnabled } from "@/auth/local-dev-auth-shortcuts.ts";
import type { PgPool } from "@/db/pool.ts";
import { NotFoundError, ValidationError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import { isValidUUID } from "@/shared/validation.ts";

const log = createLogger("dev-login-as");

/**
 * localStorage keys the UI reads at boot (`ui/src/lib/storage-keys.ts`).
 * The dev login page writes them directly, so they must stay in sync.
 */
export const UI_AUTH_TOKEN_STORAGE_KEY = "somic_auth_token";
export const UI_CACHED_USER_STORAGE_KEY = "somic.cached_user";

export interface DevLoginAsDeps {
  pool: PgPool;
  /** The canonical session issuer from the auth handlers; its JSON body carries `token`. */
  issueSession: (req: Request, userId: string, method: "dev_login") => Promise<Response>;
}

/**
 * Issues a real session for the user matched by email (case-insensitive) or
 * id, skipping password, lockout, and email-verification checks. The UI treats
 * the browser as signed in only when the session token is in localStorage, so
 * the response is a tiny page that stores the token and then navigates to the
 * app root; opening the URL in a browser lands signed in.
 */
export function createDevLoginAsHandler({ pool, issueSession }: DevLoginAsDeps) {
  return async function handleDevLoginAs(req: Request): Promise<Response> {
    if (!isLocalDevAuthShortcutsEnabled()) {
      throw new NotFoundError("Route", "/dev/login-as");
    }

    const lastSegment = new URL(req.url).pathname.split("/").pop() ?? "";
    let identifier: string;
    try {
      identifier = decodeURIComponent(lastSegment).trim();
    } catch {
      throw new ValidationError("User identifier is not a valid URL segment");
    }
    if (!identifier) {
      throw new ValidationError("User identifier is required");
    }

    const lookup = isValidUUID(identifier)
      ? { sql: `SELECT id FROM users WHERE id = $1 AND disabled = FALSE`, value: identifier }
      : { sql: `SELECT id FROM users WHERE email = $1 AND disabled = FALSE`, value: identifier.toLowerCase() };
    const userResult = await pool.query<{ id: string }>(lookup.sql, [lookup.value]);
    const user = userResult.rows[0];
    if (!user) {
      throw new NotFoundError("User", identifier);
    }

    const session = await issueSession(req, user.id, "dev_login");
    const { token } = (await session.json()) as { token: string };
    // Relative by default: locally the request reaches the worker through the
    // Vite `/api` proxy, so the request origin is the worker, not the UI. A
    // relative target resolves against the host that holds the storage.
    const appUrl = process.env.PUBLIC_APP_URL?.trim().replace(/\/$/, "");
    const target = appUrl ? `${appUrl}/` : "/";
    const html = [
      '<!doctype html><meta charset="utf-8"><title>Signing in…</title><script>',
      `localStorage.setItem(${JSON.stringify(UI_AUTH_TOKEN_STORAGE_KEY)}, ${JSON.stringify(token)});`,
      // Removing the cached principal is what makes the UI boot treat the new
      // token as a principal change: checkSession() then calls
      // retireCachedAuthenticatedState(), which clears every user-scoped row
      // (tasks, projects, sidebar, chat drafts…) the previous account left
      // behind — the same path login() takes. Covered by the auth-store test
      // "retires the previous account's warm data … (dev login-as switch)".
      `localStorage.removeItem(${JSON.stringify(UI_CACHED_USER_STORAGE_KEY)});`,
      `location.replace(${JSON.stringify(target)});`,
      "</script>",
    ].join("\n");
    const response = new Response(html, {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    });
    const cookie = session.headers.get("Set-Cookie");
    if (cookie) response.headers.set("Set-Cookie", cookie);
    log.info("Dev login-as issued", { user_id: user.id });
    return response;
  };
}
