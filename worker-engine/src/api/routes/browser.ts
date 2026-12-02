/**
 * The in-app browser's REST surface. Every route needs a signed-in person with
 * read access to the project; the person is always the session's user, so a
 * request can only ever address its own browser, tabs and history.
 *
 *   POST   /projects/:id/browser/session              start (or retry) → session
 *   GET    /projects/:id/browser/session              poll → session
 *   POST   /projects/:id/browser/tabs                 { url } → { tab }
 *   DELETE /projects/:id/browser/tabs/:tabId
 *   POST   /projects/:id/browser/tabs/:tabId/navigate { url } | { action } → { tab }
 *   POST   /projects/:id/browser/tabs/:tabId/save-login { scope } → { login }
 *          (a project-scope save signs the other members' running browsers in at once)
 *   GET    /projects/:id/browser/history?q=&limit=8   → { items }
 *   DELETE /projects/:id/browser/history
 */

import type { BrowserTabsToolRuntime } from "@/agent/capabilities/browser-tabs-tool.ts";
import { type AuthContext, createAuthMiddleware } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import {
  createProjectAccessMiddleware,
  type ProjectAccessContext,
  projectIdFromPath,
} from "@/api/middleware/project-access.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import {
  BROWSER_ERROR_MESSAGES,
  BrowserError,
  type BrowserService,
  type BrowserStore,
} from "@/browser/service-contract.ts";
import { BrowserSiteAlreadySharedError } from "@/browser-store/logins.ts";
import { loginSiteUnclear } from "@/browser-store/registrable-domain.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  BROWSER_LOGIN_SCOPES,
  type BrowserErrorCode,
  type BrowserLoginScope,
  isBrowserTabId,
} from "@/shared/browser-contract.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import type { BrowserStreamRuntime } from "./browser-stream-ws.ts";

/** `save-login` refused: the person is signed in with another member's shared login for that site. */
export const BROWSER_SHARED_LOGIN_IN_USE_CODE = "browser_shared_login_in_use";
/** `save-login` found no cookies for the tab's site. */
export const BROWSER_NO_LOGIN_TO_SAVE_CODE = "browser_no_login_to_save";
/** Save or share refused: the partial suffix list cannot tell which site the login belongs to. */
export const BROWSER_SITE_UNCLEAR_CODE = "browser_site_unclear";
export const BROWSER_SITE_UNCLEAR_MESSAGE =
  "Awesomic can't tell which website this login belongs to, so it can't be saved or shared. You can still use it in this browser.";

const HISTORY_DEFAULT_LIMIT = 8;
const HISTORY_MAX_LIMIT = 20;
const HISTORY_QUERY_MAX_LENGTH = 200;
const BODY_MAX_BYTES = 8 * 1024;

const PROJECT_PATH = /^\/projects\/([0-9a-f-]{36})\/browser\//i;
const TAB_PATH = /^\/projects\/[0-9a-f-]{36}\/browser\/tabs\/([^/]+)/i;

const BROWSER_ERROR_STATUS: Record<BrowserErrorCode, number> = {
  browser_unavailable: 503,
  browser_not_started: 409,
  browser_capacity: 409,
  browser_tab_not_found: 404,
  browser_stale_ref: 409,
  browser_user_in_control: 409,
  browser_timeout: 504,
  browser_navigation_failed: 502,
  browser_action_failed: 422,
  browser_op_not_allowed: 400,
  browser_url_not_allowed: 400,
  browser_address_blocked: 403,
  browser_unauthorized: 502,
};

/** A browser error body: `code` for the app to key off, `message` a plain sentence a person can read. */
export function browserJsonError(status: number, code: string, message: string): Response {
  return jsonResponse({ error: "BrowserError", code, message, statusCode: status }, status);
}

/** A `BrowserError` as its code's plain message: its own text may come from the host and name internals. */
export function browserErrorResponse(error: BrowserError): Response {
  return browserJsonError(BROWSER_ERROR_STATUS[error.code], error.code, BROWSER_ERROR_MESSAGES[error.code]);
}

function tabIdFrom(req: Request): string {
  const raw = TAB_PATH.exec(new URL(req.url).pathname)?.[1] ?? "";
  if (!isBrowserTabId(raw)) throw new NotFoundError("browser tab", "not_found");
  return raw.toLowerCase();
}

function parseUrlBody(body: Record<string, unknown>): string {
  if (typeof body.url !== "string" || body.url.length === 0 || body.url.length > 8192) {
    throw new ValidationError("Body must be { url: string }", { url: "invalid" });
  }
  return body.url;
}

function parseNavigation(body: Record<string, unknown>): { url: string } | { action: "back" | "forward" | "reload" } {
  if (typeof body.action === "string") {
    if (body.action === "back" || body.action === "forward" || body.action === "reload") return { action: body.action };
    throw new ValidationError("action must be back, forward or reload", { action: "invalid" });
  }
  return { url: parseUrlBody(body) };
}

function parseScope(body: Record<string, unknown>): BrowserLoginScope {
  const scope = body.scope;
  if (typeof scope !== "string" || !(BROWSER_LOGIN_SCOPES as readonly string[]).includes(scope)) {
    throw new ValidationError("scope must be user or project", { scope: "invalid" });
  }
  return scope as BrowserLoginScope;
}

function parseHistoryQuery(req: Request): { q: string; limit: number } {
  const params = new URL(req.url).searchParams;
  const q = (params.get("q") ?? "").trim().slice(0, HISTORY_QUERY_MAX_LENGTH);
  const rawLimit = Number(params.get("limit") ?? HISTORY_DEFAULT_LIMIT);
  const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), HISTORY_MAX_LIMIT) : HISTORY_DEFAULT_LIMIT;
  return { q, limit };
}

export function createBrowserRouteHandlers(pool: PgPool, service: BrowserService, store: BrowserStore) {
  const { withProjectAccess } = createProjectAccessMiddleware(pool);
  const inProject = (handler: (req: Request, ctx: ProjectAccessContext) => Promise<Response>) => {
    const guarded = withProjectAccess(projectIdFromPath(PROJECT_PATH))(async (req, ctx) => {
      try {
        return await handler(req, ctx);
      } catch (error) {
        if (error instanceof BrowserError) return browserErrorResponse(error);
        throw error;
      }
    });
    return (req: Request, ctx: AuthContext) => guarded(req, ctx);
  };

  return {
    startSession: inProject(async (_req, ctx) =>
      jsonResponse(await service.session({ projectId: ctx.projectId, userId: ctx.userId, start: true })),
    ),
    pollSession: inProject(async (_req, ctx) =>
      jsonResponse(await service.session({ projectId: ctx.projectId, userId: ctx.userId, start: false })),
    ),
    openTab: inProject(async (req, ctx) => {
      const url = parseUrlBody(await readJsonBody(req, { maxBytes: BODY_MAX_BYTES }));
      return jsonResponse({ tab: await service.openTab({ projectId: ctx.projectId, userId: ctx.userId, url }) }, 201);
    }),
    closeTab: inProject(async (req, ctx) => {
      await service.closeTab({ projectId: ctx.projectId, userId: ctx.userId, tabId: tabIdFrom(req) });
      return new Response(null, { status: 204 });
    }),
    navigate: inProject(async (req, ctx) => {
      const tabId = tabIdFrom(req);
      const to = parseNavigation(await readJsonBody(req, { maxBytes: BODY_MAX_BYTES }));
      return jsonResponse({ tab: await service.navigate({ projectId: ctx.projectId, userId: ctx.userId, tabId, to }) });
    }),
    saveLogin: inProject(async (req, ctx) => {
      const tabId = tabIdFrom(req);
      const scope = parseScope(await readJsonBody(req, { maxBytes: BODY_MAX_BYTES }));
      if (scope === "project" && ctx.projectRole === "viewer") {
        return browserJsonError(
          403,
          "forbidden",
          "Only project editors can share a login with the project. Save it for Just me instead.",
        );
      }
      // A talent working in a client's project keeps their logins to themselves.
      if (scope === "project" && ctx.externalTalent !== null) {
        return browserJsonError(
          403,
          "forbidden",
          "Logins can't be shared with a client's project. Save it for Just me instead.",
        );
      }
      const captured = await service.captureSiteCookies({ projectId: ctx.projectId, userId: ctx.userId, tabId });
      if (loginSiteUnclear(captured.site, captured.cookies, { sharing: scope === "project" })) {
        return browserJsonError(422, BROWSER_SITE_UNCLEAR_CODE, BROWSER_SITE_UNCLEAR_MESSAGE);
      }
      const shared = await store.sharedLoginOwner(ctx.projectId, ctx.userId, captured.site);
      if (shared) {
        const owner = shared.owner_name?.trim() || "another member";
        return browserJsonError(
          409,
          BROWSER_SHARED_LOGIN_IN_USE_CODE,
          `You're signed in with ${owner}'s shared login, so only ${owner} can save it. Sign out of the site in this tab to save your own.`,
        );
      }
      if (captured.cookies.length === 0) {
        return browserJsonError(
          422,
          BROWSER_NO_LOGIN_TO_SAVE_CODE,
          `There's no sign-in to save for ${captured.site}. Sign in to the site in this tab first.`,
        );
      }
      let login: Awaited<ReturnType<typeof store.saveLogin>>;
      try {
        login = await store.saveLogin({
          projectId: ctx.projectId,
          ownerUserId: ctx.userId,
          scope,
          site: captured.site,
          cookies: captured.cookies,
        });
      } catch (error) {
        // Another member shared this site with the project a moment ago.
        if (error instanceof BrowserSiteAlreadySharedError) return browserJsonError(409, error.code, error.message);
        throw error;
      }
      if (scope === "project") {
        await service.pushSharedLogin({
          projectId: ctx.projectId,
          ownerUserId: ctx.userId,
          login: { site: captured.site, cookies: captured.cookies, shared: true },
        });
      }
      return jsonResponse({ login }, 201);
    }),
    searchHistory: inProject(async (req, ctx) => {
      const { q, limit } = parseHistoryQuery(req);
      return jsonResponse({ entries: await store.searchHistory(ctx.projectId, ctx.userId, q, limit) });
    }),
    clearHistory: inProject(async (_req, ctx) => {
      await store.clearHistory(ctx.projectId, ctx.userId);
      return new Response(null, { status: 204 });
    }),
  };
}

export function buildBrowserRouteEntries(
  pool: PgPool,
  service: BrowserService,
  store: BrowserStore,
): RouteEntry<AuthContext>[] {
  const handlers = createBrowserRouteHandlers(pool, service, store);
  const { withAuth } = createAuthMiddleware(pool);
  const auth = (handler: (req: Request, ctx: AuthContext) => Promise<Response>) => withErrorHandler(withAuth(handler));
  const base = "/projects/:projectId(uuid)/browser";
  return [
    {
      id: "projects.browser.session.start",
      method: "POST",
      path: `${base}/session`,
      access: "auth",
      handler: auth(handlers.startSession),
    },
    {
      id: "projects.browser.session.get",
      method: "GET",
      path: `${base}/session`,
      access: "auth",
      handler: auth(handlers.pollSession),
    },
    {
      id: "projects.browser.tabs.create",
      method: "POST",
      path: `${base}/tabs`,
      access: "auth",
      handler: auth(handlers.openTab),
    },
    {
      id: "projects.browser.tabs.delete",
      method: "DELETE",
      path: `${base}/tabs/:tabId(uuid)`,
      access: "auth",
      handler: auth(handlers.closeTab),
    },
    {
      id: "projects.browser.tabs.navigate",
      method: "POST",
      path: `${base}/tabs/:tabId(uuid)/navigate`,
      access: "auth",
      handler: auth(handlers.navigate),
    },
    {
      id: "projects.browser.tabs.save-login",
      method: "POST",
      path: `${base}/tabs/:tabId(uuid)/save-login`,
      access: "auth",
      handler: auth(handlers.saveLogin),
    },
    {
      id: "projects.browser.history.search",
      method: "GET",
      path: `${base}/history`,
      access: "auth",
      handler: auth(handlers.searchHistory),
    },
    {
      id: "projects.browser.history.clear",
      method: "DELETE",
      path: `${base}/history`,
      access: "auth",
      handler: auth(handlers.clearHistory),
    },
  ];
}

/** What the API server needs of the in-app browser. */
export interface ServerBrowserDeps {
  runtime: BrowserStreamRuntime & { service: BrowserService };
  store: BrowserStore;
  /** Keychain → Browser logins routes (`api/routes/keychain-browser-logins.ts`). */
  loginRouteEntries: RouteEntry<AuthContext>[];
  /** The agent tool's host side, for the sandbox tool broker (`browserTabsBrokerDeps`). */
  brokerDeps: { browserTabs: BrowserTabsToolRuntime };
}

/** Every browser route the server mounts: the tab/session/history routes and the saved-login routes. */
export function buildServerBrowserRouteEntries(pool: PgPool, browser: ServerBrowserDeps): RouteEntry<AuthContext>[] {
  return [...buildBrowserRouteEntries(pool, browser.runtime.service, browser.store), ...browser.loginRouteEntries];
}
