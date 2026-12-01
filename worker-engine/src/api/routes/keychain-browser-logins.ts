/**
 * Keychain → Browser logins: cookies a person imports from a file, kept for
 * themselves or shared with a project, and injected into browsers when they
 * start. No response ever carries a cookie value; a list shows the site, scope,
 * owner and cookie count. The request body of an import is never logged.
 *
 * Who may do what — anything else reads as missing (404):
 *   list   — your own logins; with `project_id` (you can read the project) also
 *            every login shared with it.
 *   import — into your own scope, or into a project you can edit.
 *   change — owner only; sharing into a project needs edit access there.
 *   delete — owner only.
 * Sharing a login with a project (import or change of scope) signs every other
 * member's running browser in with it at once; it wins on its site. A login
 * whose site the suffix list cannot tell (`isUnclearSiteHost`) is never
 * shared: 422 `browser_site_unclear`.
 * Unsharing or deleting a shared login signs every other member of that project
 * out of the site, in running browsers and saved sessions; the owner stays in.
 * When that cannot be confirmed the row stays as it was: 503
 * `browser_unavailable`, and the person tries again.
 * A person keeps at most `BROWSER_LOGINS_PER_SCOPE_MAX` sites per scope: an
 * import or a move (share/unshare) past it is 422 `browser_login_limit`.
 * A project shares one login per site: sharing a site another member already
 * shares there (import or change of scope) is 409 `browser_site_already_shared`,
 * before anything is written or anyone is signed out; a race is refused the same
 * way inside the write's transaction.
 */

import type { AuthContext } from "@/api/middleware/auth.ts";
import { createAuthMiddleware } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import { jsonResponse, readSensitiveJsonBody } from "@/api/utils.ts";
import { BrowserError, type BrowserService } from "@/browser/service-contract.ts";
import { CookieFileError, parseCookieFile } from "@/browser-store/cookie-file.ts";
import {
  BROWSER_LOGINS_PER_SCOPE_MAX,
  type BrowserLoginRow,
  BrowserSiteAlreadySharedError,
  browserLoginSitesInScope,
  deleteBrowserLogin,
  firstSiteSharedByOther,
  getBrowserLogin,
  getBrowserLoginSummary,
  listBrowserLogins,
  listTeamSharedBrowserLogins,
  loadBrowserLoginForStart,
  rescopeBrowserLogin,
  upsertBrowserLogin,
} from "@/browser-store/logins.ts";
import { forgetSharedSiteForOthers } from "@/browser-store/member-cleanup.ts";
import { loginSiteUnclear } from "@/browser-store/registrable-domain.ts";
import { PgBrowserStore } from "@/browser-store/store.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  BROWSER_LOGIN_IMPORT_LIMITS,
  BROWSER_LOGIN_SCOPES,
  type BrowserLoginScope,
} from "@/shared/browser-contract.ts";
import { isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";
import { BROWSER_SITE_UNCLEAR_CODE, BROWSER_SITE_UNCLEAR_MESSAGE, browserJsonError } from "./browser.ts";

/** An import would take a person past `BROWSER_LOGINS_PER_SCOPE_MAX` sites in one scope. */
export const BROWSER_LOGIN_LIMIT_CODE = "browser_login_limit";

import { requireProjectEditorOrAdmin, requireProjectReader } from "./mcp-installation-ops.ts";

/** Project access checks; the defaults are the ones every sibling keychain route uses. */
interface BrowserLoginProjectAccess {
  read(pool: PgPool, projectId: string, ctx: AuthContext): Promise<void>;
  edit(pool: PgPool, projectId: string, ctx: AuthContext): Promise<void>;
}

const DEFAULT_ACCESS: BrowserLoginProjectAccess = { read: requireProjectReader, edit: requireProjectEditorOrAdmin };

function notFound(): never {
  throw new NotFoundError("browser_login", "not_found");
}

function isScope(value: unknown): value is BrowserLoginScope {
  return typeof value === "string" && (BROWSER_LOGIN_SCOPES as readonly string[]).includes(value);
}

function siteUnclearResponse(): Response {
  return jsonResponse(
    {
      error: "BrowserLoginError",
      code: BROWSER_SITE_UNCLEAR_CODE,
      message: BROWSER_SITE_UNCLEAR_MESSAGE,
      statusCode: 422,
    },
    422,
  );
}

/** 409 `browser_site_already_shared`, in the error's own words (it names the sharing member). */
function siteAlreadySharedResponse(error: BrowserSiteAlreadySharedError): Response {
  return jsonResponse({ error: "BrowserLoginError", code: error.code, message: error.message, statusCode: 409 }, 409);
}

/** The last path segment; the router has already matched its shape. */
function lastSegment(req: Request): string {
  return new URL(req.url).pathname.replace(/\/+$/, "").split("/").pop() ?? "";
}

export function createBrowserLoginHandlers(deps: {
  pool: PgPool;
  service: Pick<BrowserService, "forgetSite" | "pushSharedLogin">;
  access?: BrowserLoginProjectAccess;
}) {
  const { pool, service } = deps;
  const access = deps.access ?? DEFAULT_ACCESS;
  const store = new PgBrowserStore(pool);

  /** The scope row id a write targets, after the caller's access to it is checked. */
  async function targetScopeId(ctx: AuthContext, scope: BrowserLoginScope, projectId: unknown): Promise<string> {
    if (scope === "user") return ctx.userId;
    if (typeof projectId !== "string" || !isValidUUID(projectId)) {
      throw new ValidationError("project_id is required to share with a project", { project_id: "uuid" });
    }
    await access.edit(pool, projectId, ctx);
    return projectId;
  }

  async function ownLogin(ctx: AuthContext, req: Request): Promise<BrowserLoginRow> {
    const id = lastSegment(req);
    if (!isValidUUID(id)) notFound();
    const login = await getBrowserLogin(pool, id);
    if (!login || login.owner_user_id !== ctx.userId) notFound();
    return login;
  }

  /**
   * Signs the other members out before the shared row changes, so a retry still
   * finds it. Answers the 503 to send when that could not be confirmed, else null.
   */
  async function unshare(login: BrowserLoginRow): Promise<Response | null> {
    if (login.scope_type !== "project") return null;
    try {
      await forgetSharedSiteForOthers(store, service, {
        projectId: login.scope_id,
        site: login.site,
        ownerUserId: login.owner_user_id,
      });
    } catch (error) {
      if (!(error instanceof BrowserError)) throw error;
      return browserJsonError(
        503,
        "browser_unavailable",
        `Couldn't sign everyone out of ${login.site} yet — try again.`,
      );
    }
    return null;
  }

  /** Signs the other members' running browsers in with a login that just became project-shared. */
  async function share(id: string): Promise<void> {
    const login = await getBrowserLogin(pool, id);
    if (login?.scope_type !== "project") return;
    const forStart = await loadBrowserLoginForStart(pool, login);
    if (!forStart) return;
    await service.pushSharedLogin({ projectId: login.scope_id, ownerUserId: login.owner_user_id, login: forStart });
  }

  /** The 409 to send when another member already shares one of `sites` with the project, else null. */
  async function sharedByOther(
    ctx: AuthContext,
    scope: BrowserLoginScope,
    scopeId: string,
    sites: readonly string[],
  ): Promise<Response | null> {
    if (scope !== "project") return null;
    const taken = await firstSiteSharedByOther(pool, { projectId: scopeId, userId: ctx.userId, sites });
    return taken ? siteAlreadySharedResponse(new BrowserSiteAlreadySharedError(taken.owner_name, taken.site)) : null;
  }

  async function list(req: Request, ctx: AuthContext): Promise<Response> {
    const projectId = new URL(req.url).searchParams.get("project_id");
    if (projectId !== null) {
      if (!isValidUUID(projectId)) throw new ValidationError("project_id must be a uuid", { project_id: "uuid" });
      await access.read(pool, projectId, ctx);
    }
    const logins = await listBrowserLogins(pool, { userId: ctx.userId, projectId });
    if (projectId !== null || !ctx.teamId) return jsonResponse({ logins });
    // The Keychain page (no project): also the logins teammates shared with projects this person can read.
    const shared = await listTeamSharedBrowserLogins(pool, { userId: ctx.userId, teamId: ctx.teamId });
    const readable = new Set<string>();
    for (const sharedProject of new Set(shared.flatMap((login) => (login.project_id ? [login.project_id] : [])))) {
      try {
        await access.read(pool, sharedProject, ctx);
        readable.add(sharedProject);
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error;
      }
    }
    const visible = shared.filter((login) => login.project_id !== null && readable.has(login.project_id));
    return jsonResponse({ logins: [...logins, ...visible].sort((a, b) => a.site.localeCompare(b.site)) });
  }

  async function importFile(req: Request, ctx: AuthContext): Promise<Response> {
    const body = await readSensitiveJsonBody<{ content?: unknown; scope?: unknown; project_id?: unknown }>(req, {
      maxBytes: BROWSER_LOGIN_IMPORT_LIMITS.maxBodyBytes,
    });
    const scope = body.scope ?? "user";
    if (!isScope(scope)) throw new ValidationError("scope must be user or project", { scope: "enum" });
    if (typeof body.content !== "string") throw new ValidationError("content must be text", { content: "string" });
    const scopeId = await targetScopeId(ctx, scope, body.project_id);
    let parsed: ReturnType<typeof parseCookieFile>;
    try {
      parsed = parseCookieFile(body.content);
    } catch (error) {
      if (!(error instanceof CookieFileError)) throw error;
      return jsonResponse(
        {
          error: "BrowserLoginImportError",
          code: error.code,
          message: error.message,
          row: error.row,
          statusCode: 400,
        },
        400,
      );
    }
    if (
      scope === "project" &&
      parsed.sites.some((group) => loginSiteUnclear(group.site, group.cookies, { sharing: true }))
    ) {
      return siteUnclearResponse();
    }
    const refusedByLimit = await overLimit(
      ctx,
      scope,
      scopeId,
      parsed.sites.map((group) => group.site),
      "this import",
      "Delete some logins or import a file with fewer sites.",
    );
    if (refusedByLimit) return refusedByLimit;
    const taken = await sharedByOther(
      ctx,
      scope,
      scopeId,
      parsed.sites.map((group) => group.site),
    );
    if (taken) return taken;
    const logins = [];
    for (const group of parsed.sites) {
      let id: string;
      try {
        id = await upsertBrowserLogin(pool, {
          ownerUserId: ctx.userId,
          scopeType: scope,
          scopeId,
          site: group.site,
          cookies: group.cookies,
        });
      } catch (error) {
        if (error instanceof BrowserSiteAlreadySharedError) return siteAlreadySharedResponse(error);
        throw error;
      }
      await share(id);
      logins.push(await getBrowserLoginSummary(pool, id, ctx.userId));
    }
    return jsonResponse({
      logins: logins.filter((login) => login !== null),
      imported_cookies: parsed.cookie_count,
      google_skipped: parsed.google_skipped,
      expired_skipped: parsed.expired_skipped,
    });
  }

  /**
   * 422 `browser_login_limit` when adding `sites` would take the person past
   * `BROWSER_LOGINS_PER_SCOPE_MAX` sites in the scope (a site already kept there counts once).
   */
  async function overLimit(
    ctx: AuthContext,
    scope: BrowserLoginScope,
    scopeId: string,
    sites: readonly string[],
    what: string,
    nextStep: string,
  ): Promise<Response | null> {
    const kept = await browserLoginSitesInScope(pool, { ownerUserId: ctx.userId, scopeType: scope, scopeId });
    const total = new Set([...kept, ...sites]).size;
    if (total <= BROWSER_LOGINS_PER_SCOPE_MAX) return null;
    const where = scope === "project" ? "shared with a project" : "for yourself";
    return jsonResponse(
      {
        error: "BrowserLoginImportError",
        code: BROWSER_LOGIN_LIMIT_CODE,
        message: `You can keep up to ${BROWSER_LOGINS_PER_SCOPE_MAX} site logins ${where}, and ${what} would make ${total}. ${nextStep}`,
        statusCode: 422,
      },
      422,
    );
  }

  async function rescope(req: Request, ctx: AuthContext): Promise<Response> {
    const login = await ownLogin(ctx, req);
    const body = await readSensitiveJsonBody<{ scope?: unknown; project_id?: unknown }>(req, { maxBytes: 4096 });
    if (!isScope(body.scope)) throw new ValidationError("scope must be user or project", { scope: "enum" });
    const scopeId = await targetScopeId(ctx, body.scope, body.project_id);
    if (login.scope_type === body.scope && login.scope_id === scopeId) {
      return jsonResponse({ login: await getBrowserLoginSummary(pool, login.id, ctx.userId) });
    }
    if (body.scope === "project") {
      const cookies = (await loadBrowserLoginForStart(pool, login))?.cookies ?? [];
      if (loginSiteUnclear(login.site, cookies, { sharing: true })) return siteUnclearResponse();
    }
    const refusedByLimit = await overLimit(
      ctx,
      body.scope,
      scopeId,
      [login.site],
      "moving this one",
      "Delete some logins there first.",
    );
    if (refusedByLimit) return refusedByLimit;
    const taken = await sharedByOther(ctx, body.scope, scopeId, [login.site]);
    if (taken) return taken;
    const refused = await unshare(login);
    if (refused) return refused;
    let id: string;
    try {
      id = await rescopeBrowserLogin(pool, login, { scopeType: body.scope, scopeId });
    } catch (error) {
      if (error instanceof BrowserSiteAlreadySharedError) return siteAlreadySharedResponse(error);
      throw error;
    }
    await share(id);
    return jsonResponse({ login: await getBrowserLoginSummary(pool, id, ctx.userId) });
  }

  async function remove(req: Request, ctx: AuthContext): Promise<Response> {
    const login = await ownLogin(ctx, req);
    const refused = await unshare(login);
    if (refused) return refused;
    if (!(await deleteBrowserLogin(pool, login.id))) notFound();
    return new Response(null, { status: 204 });
  }

  return { list, importFile, rescope, remove };
}

/**
 * The browser-logins route family; `server.ts` mounts it ahead of the central
 * registry (`BrowserStoreFactories.buildLoginRouteEntries`).
 */
export function buildBrowserLoginRouteEntries(input: {
  pool: PgPool;
  service: Pick<BrowserService, "forgetSite" | "pushSharedLogin">;
}): RouteEntry<AuthContext>[] {
  const { pool, service } = input;
  const handlers = createBrowserLoginHandlers({ pool, service });
  const { withAuth } = createAuthMiddleware(pool);
  return [
    {
      id: "keychain.browser_logins.list",
      method: "GET",
      path: "/keychain/browser-logins",
      access: "auth",
      handler: withErrorHandler(withAuth(handlers.list)),
    },
    {
      id: "keychain.browser_logins.import",
      method: "POST",
      path: "/keychain/browser-logins/import",
      access: "auth",
      handler: withErrorHandler(withAuth(handlers.importFile)),
    },
    {
      id: "keychain.browser_logins.update",
      method: "PATCH",
      path: "/keychain/browser-logins/:id(uuid)",
      access: "auth",
      handler: withErrorHandler(withAuth(handlers.rescope)),
    },
    {
      id: "keychain.browser_logins.delete",
      method: "DELETE",
      path: "/keychain/browser-logins/:id(uuid)",
      access: "auth",
      handler: withErrorHandler(withAuth(handlers.remove)),
    },
  ];
}
