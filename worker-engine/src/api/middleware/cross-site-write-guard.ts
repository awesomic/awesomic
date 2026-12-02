/**
 * Cross-site write guard.
 *
 * The session cookie is `SameSite=Lax`, so a browser attaches it to every
 * request from a *same-site* page — and every published site on a
 * subdomain of the legacy site domain is same-site with the app. Without this
 * guard such a page could fire a credentialed `no-cors` POST (a `text/plain`
 * body needs no CORS preflight) and join the visitor to another team, start a
 * paid turn, or edit and delete their data. CORS only hides the response; it
 * never stopped the write.
 *
 * The rule, applied once at the HTTP boundary before any route runs: an unsafe
 * method that carries a session cookie is admitted only when the browser
 * attests the request came from the app itself.
 *
 * - `Sec-Fetch-Site: same-origin` → admitted. Browser-set, a page cannot forge it.
 * - `Sec-Fetch-Site: none` → admitted. A user-initiated request (address bar,
 *   bookmark); no page can produce it.
 * - `same-site` / `cross-site`, or no `Sec-Fetch-Site` at all (older browsers)
 *   with an `Origin` → admitted only when that Origin is an exact entry of the
 *   CORS allowlist (the local Vite origin, the Studio app origins).
 * - Anything else is rejected with 403: an unknown `Sec-Fetch-Site` value, a
 *   cross-site request without an allowlisted Origin, `Origin: null`, and a
 *   write that carries neither `Sec-Fetch-Site` nor `Origin`. That last shape is
 *   what an old browser sends for a form POST from a same-site page, so it is
 *   not proof of a non-browser caller. No first-party client writes with the
 *   session cookie alone: the app, the desktop and iOS shells, MCP, the CLI and
 *   the runner send a bearer token, and the app's own cookie writes carry
 *   `Sec-Fetch-Site: same-origin`.
 *
 * Requests without a session cookie are out of scope: bearer-token clients (the
 * UI's own fetches, MCP, CLI, runner and sandbox token routes) and signed
 * server-to-server webhooks carry no ambient credential a foreign page could
 * borrow.
 *
 * The routes that issue a session (`SESSION_ISSUING_PATHS`) are guarded with no
 * cookie at all. A visitor who is not signed in has no cookie, and a foreign page
 * that posts the attacker's credentials (or verification/reset token) there would
 * sign the visitor into the attacker's account (login CSRF): the browser stores the
 * `SameSite=Lax` cookie a top-level POST response sets. Those routes take a JSON
 * body only, which a page can send to another origin only after a CORS preflight
 * the API refuses, and the browser's Sec-Fetch-Site/Origin must name the app or be
 * absent (a non-browser client).
 *
 * One path is admitted by name: the runtime preview gateway. The previewed app
 * runs in an opaque-origin sandbox (`Origin: null`) and its own form posts and
 * fetches must reach it; the gateway authorizes every method with the preview
 * token in the path and strips Studio's session cookie before forwarding, so the
 * cookie never authenticates anything there.
 */
import { ForbiddenError, WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import { extractSessionCookieToken } from "../auth-cookies.ts";
import { pathMatchesRoutePattern } from "../route-registry.ts";
import { SIGNIN_CODE_PATH } from "../routes/auth-first-run.ts";
import { EMAIL_CONFIRM_PATH } from "../routes/email-confirm-constants.ts";
import { AD_CLICK_PATH, MARKETING_VISITOR_PATH } from "../routes/marketing-visitor.ts";
import { NATIVE_LOGIN_EXCHANGE_PATH } from "../routes/native-login-exchange.ts";
import { QR_LOGIN_COMPLETE_PATH } from "../routes/qr-login.ts";
import { isRuntimePreviewPath } from "../routes/runtime-preview.ts";
import { isAllowedCorsOrigin } from "./cors.ts";
import { errorToResponse } from "./error-handler.ts";

const log = createLogger("cross-site-write-guard");

const UNSAFE_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** `Sec-Fetch-Site` values that prove the request did not come from another page. */
const BROWSER_ATTESTED_FETCH_SITES: ReadonlySet<string> = new Set(["same-origin", "none"]);

/** `Sec-Fetch-Site` values that name another page, which then must be an allowlisted Origin. */
const OTHER_PAGE_FETCH_SITES: ReadonlySet<string> = new Set(["same-site", "cross-site"]);

/**
 * Public routes whose response signs the caller in (`issueSessionResponse` in
 * `routes/auth.ts`), as declared in the route table (the `/api` prefix is stripped
 * before the worker sees a path). A new route that issues a session belongs here.
 */
export const SESSION_ISSUING_PATHS: ReadonlySet<string> = new Set([
  "/auth/login",
  "/auth/register",
  // First run: the setup link creates the owner and signs them in; `./awesomic open`'s code signs them back in.
  "/auth/install",
  SIGNIN_CODE_PATH,
  "/auth/verify-email",
  "/auth/password-reset/confirm",
  QR_LOGIN_COMPLETE_PATH,
  NATIVE_LOGIN_EXCHANGE_PATH,
  EMAIL_CONFIRM_PATH,
]);

/**
 * Public routes that set a cookie for a visitor who is not signed in, without issuing a
 * session: the marketing visitor id and the ad click ids (`routes/marketing-visitor.ts`). They take the
 * same-app verdict as `SESSION_ISSUING_PATHS`, cookie or not, and for every method: a
 * foreign page can neither post there silently in the background nor read back the id
 * the cookie holds. Their handlers own the JSON body requirement. A top-level navigation
 * to a landing URL carrying a visitor or ad click id is not blocked: that landing is the feature's entry
 * point, and the app itself then posts the id, by design.
 */
const VISITOR_COOKIE_PATHS: ReadonlySet<string> = new Set([MARKETING_VISITOR_PATH, AD_CLICK_PATH]);

export const CROSS_SITE_WRITE_REJECTED_MESSAGE = "Cross-site request rejected";
export const SESSION_ISSUING_REQUEST_NOT_JSON_MESSAGE = "Content-Type must be application/json";

type CrossSiteWriteVerdict = "admit" | "reject";

/** Matched the way the router matches, so every spelling it dispatches to a guarded route is guarded. */
function matchesAnyRoutePath(paths: ReadonlySet<string>, pathname: string): boolean {
  for (const path of paths) if (pathMatchesRoutePattern(path, pathname)) return true;
  return false;
}
type SessionIssuingVerdict = "admit" | "reject-cross-site" | "reject-not-json";

/**
 * Whether the browser's own headers place this request on the app. `noHeaders` decides a
 * request that carries neither Sec-Fetch-Site nor Origin.
 */
function requestComesFromApp(req: Request, noHeaders: "admit" | "reject"): boolean {
  const fetchSite = req.headers.get("sec-fetch-site");
  if (fetchSite !== null && BROWSER_ATTESTED_FETCH_SITES.has(fetchSite)) return true;
  if (fetchSite !== null && !OTHER_PAGE_FETCH_SITES.has(fetchSite)) return false;

  const origin = req.headers.get("origin");
  if (origin === null) return fetchSite === null && noHeaders === "admit";
  return isAllowedCorsOrigin(origin);
}

export function crossSiteCookieWriteVerdict(req: Request): CrossSiteWriteVerdict {
  if (!UNSAFE_METHODS.has(req.method)) return "admit";
  if (!extractSessionCookieToken(req)) return "admit";
  if (isRuntimePreviewPath(new URL(req.url).pathname)) return "admit";
  return requestComesFromApp(req, "reject") ? "admit" : "reject";
}

function isJsonContentType(value: string | null): boolean {
  return value?.split(";")[0]?.trim().toLowerCase() === "application/json";
}

/**
 * The login-CSRF rule for `SESSION_ISSUING_PATHS`, applied whether or not a cookie is
 * present. A request with neither Sec-Fetch-Site nor Origin is admitted: no browser
 * sends a JSON body to another origin that way, so it is a non-browser client, which
 * has no visitor to sign in.
 */
export function sessionIssuingRequestVerdict(req: Request): SessionIssuingVerdict {
  if (!UNSAFE_METHODS.has(req.method)) return "admit";
  if (!matchesAnyRoutePath(SESSION_ISSUING_PATHS, new URL(req.url).pathname)) return "admit";
  if (!requestComesFromApp(req, "admit")) return "reject-cross-site";
  return isJsonContentType(req.headers.get("content-type")) ? "admit" : "reject-not-json";
}

/**
 * The same-app rule for `VISITOR_COOKIE_PATHS`, cookie or not, every method (a CORS
 * preflight is answered before this guard runs). A request with neither Sec-Fetch-Site nor
 * Origin is a non-browser client, which has no visitor to mislabel.
 */
function visitorCookieRequestVerdict(req: Request): CrossSiteWriteVerdict {
  if (!matchesAnyRoutePath(VISITOR_COOKIE_PATHS, new URL(req.url).pathname)) return "admit";
  return requestComesFromApp(req, "admit") ? "admit" : "reject";
}

function logRejection(message: string, req: Request): void {
  // One line per rejection, so a legitimate client this guard breaks shows up in
  // the logs. Only the first path segment is kept: a deeper one can carry a join
  // code or another bearer-like value.
  log.warn(message, {
    method: req.method,
    path_root: `/${new URL(req.url).pathname.split("/")[1] ?? ""}`,
    sec_fetch_site: req.headers.get("sec-fetch-site"),
    origin: req.headers.get("origin"),
  });
}

/**
 * 403 for a cookie-authenticated cross-site write or a cross-site request to a
 * session-issuing or visitor-cookie route, 415 for a session-issuing request whose
 * body is not JSON, otherwise null.
 */
export function rejectCrossSiteCookieWrite(req: Request): Response | null {
  const issuing = sessionIssuingRequestVerdict(req);
  if (issuing === "reject-cross-site") {
    logRejection("Cross-site sign-in request rejected", req);
    return errorToResponse(new ForbiddenError(CROSS_SITE_WRITE_REJECTED_MESSAGE));
  }
  if (issuing === "reject-not-json") {
    logRejection("Non-JSON sign-in request rejected", req);
    return errorToResponse(new WorkerError(SESSION_ISSUING_REQUEST_NOT_JSON_MESSAGE, "UNSUPPORTED_MEDIA_TYPE", 415));
  }
  if (visitorCookieRequestVerdict(req) === "reject") {
    logRejection("Cross-site visitor cookie request rejected", req);
    return errorToResponse(new ForbiddenError(CROSS_SITE_WRITE_REJECTED_MESSAGE));
  }
  if (crossSiteCookieWriteVerdict(req) === "admit") return null;
  logRejection("Cross-site cookie write rejected", req);
  return errorToResponse(new ForbiddenError(CROSS_SITE_WRITE_REJECTED_MESSAGE));
}
