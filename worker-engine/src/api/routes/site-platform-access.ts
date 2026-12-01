import { createHmac, timingSafeEqual } from "node:crypto";
import { isSecureCookieRequest } from "@/api/auth-cookies.ts";
import {
  PLATFORM_SITE_ROBOTS_HEADER_VALUE,
  parseStudioHost,
  parseVercelAppHost,
  platformSiteHostForAppOrigin,
} from "@/api/lib/site-domain-helpers.ts";
import {
  SITE_PATH_CAPABILITY_MARK,
  SITE_PATH_LINK_PREFIX,
  type SitePathRequest,
  sitePathLinksOrigin,
} from "@/api/lib/site-path-links.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { accessRoleAllows, resolveProjectAccess } from "@/projects/collaboration.ts";
import { deriveSomicSecretSubkey, SOMIC_SECRET_ENC_KEY_ENV } from "@/secrets/key-material.ts";
import { isValidUUID } from "@/shared/validation.ts";

export const SITE_PLATFORM_ACCESS_PROJECT = "project";
export const SITE_PLATFORM_ACCESS_PUBLIC = "public";
export const SITE_PLATFORM_ACCESS_VALUES = [SITE_PLATFORM_ACCESS_PROJECT, SITE_PLATFORM_ACCESS_PUBLIC] as const;
export type SitePlatformAccess = (typeof SITE_PLATFORM_ACCESS_VALUES)[number];

export const SITE_ACCESS_ROUTE_PATH = "/__studio_access";
export const SITE_ACCESS_HANDSHAKE_PUBLIC_PATH = "/api/sites/access";
export const SITE_ACCESS_HANDSHAKE_ROUTE_PATH = "/sites/access";
export const SITE_ACCESS_SITE_QUERY_KEY = "site";
export const SITE_ACCESS_RETURN_QUERY_KEY = "return";
export const SITE_ACCESS_TOKEN_QUERY_KEY = "t";
export const SITE_ACCESS_RECHECK_QUERY_KEY = "__r";
export const SITE_ACCESS_DENIED_QUERY_KEY = "denied";
export const SITE_ACCESS_RECHECK_VALUE = "1";
export const SITE_ACCESS_DENIED_VALUE = "1";
export const SITE_ACCESS_COOKIE_NAME = "__Host-site_access";
export const LOCAL_SITE_ACCESS_COOKIE_NAME = "site_access";
/** A path link's cookie is scoped to `/s/<slug>/`, so `__Host-` (which demands `Path=/`) cannot name it. */
export const PATH_SITE_ACCESS_COOKIE_NAME = "__Secure-site_access";
export const SITE_PRIVATE_CACHE_CONTROL = "private, no-store";
export const SITE_PLATFORM_CACHE_CONTROL = "public, max-age=300";
export const SITE_ACCESS_GRANT_TTL_MS = 60_000;
export const SITE_ACCESS_COOKIE_TTL_MS = 15 * 60_000;

const SITE_ACCESS_SUBKEY_INFO = "somic/site-platform-access/v1";
const SITE_PATH_CAPABILITY_LENGTH = 32;

interface SiteAccessGrant {
  typ: "grant";
  siteId: string;
  host: string;
  userId: string;
  exp: number;
}

interface SiteAccessCookieValue {
  typ: "cookie";
  siteId: string;
  userId: string;
  exp: number;
}

function signJson(secret: Uint8Array, payload: object): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${signature}`;
}

function verifyJson(secret: Uint8Array, token: string): Record<string, unknown> | null {
  const separator = token.indexOf(".");
  if (separator <= 0 || separator !== token.lastIndexOf(".")) return null;
  const encoded = token.slice(0, separator);
  const supplied = Buffer.from(token.slice(separator + 1), "base64url");
  const expected = createHmac("sha256", secret).update(encoded).digest();
  if (supplied.byteLength !== expected.byteLength || !timingSafeEqual(supplied, expected)) return null;
  try {
    const value = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function siteAccessSecret(): Buffer {
  return deriveSomicSecretSubkey(process.env[SOMIC_SECRET_ENC_KEY_ENV]?.trim(), SITE_ACCESS_SUBKEY_INFO);
}

export function signSiteAccessGrant(secret: Uint8Array, payload: Omit<SiteAccessGrant, "typ">): string {
  return signJson(secret, { ...payload, typ: "grant" });
}

export function verifySiteAccessGrant(
  secret: Uint8Array,
  token: string,
  expected: { host: string; siteId: string; now?: number },
): SiteAccessGrant | null {
  const value = verifyJson(secret, token);
  if (
    value?.typ !== "grant" ||
    value?.siteId !== expected.siteId ||
    value.host !== expected.host ||
    typeof value.userId !== "string" ||
    typeof value.exp !== "number" ||
    value.exp <= (expected.now ?? Date.now())
  ) {
    return null;
  }
  return value as unknown as SiteAccessGrant;
}

export function signSiteAccessCookieValue(secret: Uint8Array, payload: Omit<SiteAccessCookieValue, "typ">): string {
  return signJson(secret, { ...payload, typ: "cookie" });
}

export function verifySiteAccessCookieValue(
  secret: Uint8Array,
  token: string,
  expected: { siteId: string; now?: number },
): SiteAccessCookieValue | null {
  const value = verifyJson(secret, token);
  if (
    value?.typ !== "cookie" ||
    value?.siteId !== expected.siteId ||
    typeof value.userId !== "string" ||
    typeof value.exp !== "number" ||
    value.exp <= (expected.now ?? Date.now())
  ) {
    return null;
  }
  return value as unknown as SiteAccessCookieValue;
}

export function normalizeSiteReturnPath(raw: string | null | undefined): string {
  if (!raw?.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return "/";
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return "/";
  }
  return raw;
}

export function appendSiteAccessRecheck(raw: string): string {
  const path = normalizeSiteReturnPath(raw);
  const url = new URL(path, "https://site.invalid");
  url.searchParams.set(SITE_ACCESS_RECHECK_QUERY_KEY, SITE_ACCESS_RECHECK_VALUE);
  return `${url.pathname}${url.search}`;
}

/**
 * The `~<capability>` segment of a members-only path link, bound to one access
 * cookie value. A path-link document runs sandboxed (an opaque origin), so its
 * own subresource requests are cross-site and need a `SameSite=None` cookie; any
 * other site's requests would carry that cookie too. They cannot carry this
 * segment: it lives only in the viewer's own address.
 */
export function sitePathCapability(secret: Uint8Array, siteId: string, cookieValue: string): string {
  return createHmac("sha256", secret)
    .update(`path-capability\n${siteId}\n${cookieValue}`)
    .digest("base64url")
    .slice(0, SITE_PATH_CAPABILITY_LENGTH);
}

function capabilityMatches(supplied: string | null, expected: string): boolean {
  if (!supplied || supplied.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}

export function readSiteAccessCookie(req: Request, pathSiteBase?: string): string | null {
  const secure = isSecureCookieRequest(req);
  const wanted =
    pathSiteBase && secure
      ? PATH_SITE_ACCESS_COOKIE_NAME
      : secure
        ? SITE_ACCESS_COOKIE_NAME
        : LOCAL_SITE_ACCESS_COOKIE_NAME;
  for (const part of (req.headers.get("Cookie") ?? "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === wanted && value.length > 0) return value.join("=");
  }
  return null;
}

export function buildSiteAccessCookie(req: Request, value: string, pathSiteBase?: string): string {
  const secure = isSecureCookieRequest(req);
  const maxAge = `Max-Age=${SITE_ACCESS_COOKIE_TTL_MS / 1000}`;
  if (pathSiteBase) {
    // Sent from the sandboxed (opaque-origin) document's own requests, which are
    // cross-site; without HTTPS a browser refuses SameSite=None and only page loads work.
    return secure
      ? `${PATH_SITE_ACCESS_COOKIE_NAME}=${value}; HttpOnly; Secure; SameSite=None; Path=${pathSiteBase}/; ${maxAge}`
      : `${LOCAL_SITE_ACCESS_COOKIE_NAME}=${value}; HttpOnly; SameSite=Lax; Path=${pathSiteBase}/; ${maxAge}`;
  }
  const name = secure ? SITE_ACCESS_COOKIE_NAME : LOCAL_SITE_ACCESS_COOKIE_NAME;
  return `${name}=${value}; HttpOnly${secure ? "; Secure" : ""}; SameSite=Lax; Path=/; ${maxAge}`;
}

export function privateSiteHeaders(headers: Headers): Headers {
  headers.set("Cache-Control", SITE_PRIVATE_CACHE_CONTROL);
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  headers.set("X-Robots-Tag", PLATFORM_SITE_ROBOTS_HEADER_VALUE);
  headers.append("Vary", "Cookie");
  return headers;
}

function siteAccessRedirect(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      "Cache-Control": SITE_PRIVATE_CACHE_CONTROL,
      Location: location,
      "Referrer-Policy": "no-referrer",
      Vary: "Cookie",
    },
  });
}

export function siteAccessAppOrigin(): string {
  const raw = process.env.PUBLIC_APP_URL?.trim();
  if (!raw) throw new Error("PUBLIC_APP_URL is required for private platform site access");
  const url = new URL(raw);
  return url.origin;
}

export function buildSiteAccessHandshakeUrl(siteId: string, returnPath: string): string {
  const url = new URL(SITE_ACCESS_HANDSHAKE_PUBLIC_PATH, siteAccessAppOrigin());
  url.searchParams.set(SITE_ACCESS_SITE_QUERY_KEY, siteId);
  url.searchParams.set(SITE_ACCESS_RETURN_QUERY_KEY, appendSiteAccessRecheck(returnPath));
  return url.toString();
}

export function privateSiteStub(siteId: string, returnPath: string): Response {
  const signInUrl = buildSiteAccessHandshakeUrl(siteId, returnPath);
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Private page</title><style>body{font:16px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#fff;color:#18181b}main{max-width:32rem;padding:2rem;text-align:center}a{color:inherit}</style><main><h1>This page is private.</h1><p>Ask the author to open it.</p><p><a href="${escapeHtml(signInUrl)}">Sign in</a></p></main>`;
  return new Response(html, {
    status: 403,
    headers: privateSiteHeaders(
      new Headers({
        "Content-Type": "text/html; charset=utf-8",
        "X-Robots-Tag": PLATFORM_SITE_ROBOTS_HEADER_VALUE,
        "X-Content-Type-Options": "nosniff",
      }),
    ),
  });
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function isCrossOriginSubresource(req: Request): boolean {
  const site = req.headers.get("Sec-Fetch-Site")?.toLowerCase();
  if (!site || site === "same-origin" || site === "none") return false;
  const mode = req.headers.get("Sec-Fetch-Mode")?.toLowerCase();
  const destination = req.headers.get("Sec-Fetch-Dest")?.toLowerCase();
  return mode !== "navigate" || (destination !== undefined && destination !== "document");
}

function withoutSiteAccessRecheck(url: URL): string {
  url.searchParams.delete(SITE_ACCESS_RECHECK_QUERY_KEY);
  return `${url.pathname}${url.search}`;
}

function isPageLoad(req: Request): boolean {
  const mode = req.headers.get("Sec-Fetch-Mode")?.toLowerCase();
  if (!mode) return true;
  const destination = req.headers.get("Sec-Fetch-Dest")?.toLowerCase();
  return mode === "navigate" && (destination === undefined || destination === "document");
}

export function enforcePlatformSiteAccess(
  req: Request,
  site: {
    siteId: string;
    host: string;
    platformAccess: SitePlatformAccess;
    /** Set when the site is served on an app-host path link rather than its own host. */
    pathSite?: SitePathRequest;
  },
): Response | null {
  if (site.platformAccess === SITE_PLATFORM_ACCESS_PUBLIC) return null;
  if (site.pathSite) return enforcePathSiteAccess(req, { ...site, pathSite: site.pathSite });
  const url = new URL(req.url);
  const returnPath = normalizeSiteReturnPath(`${url.pathname}${url.search}`);
  const secret = siteAccessSecret();

  if (isCrossOriginSubresource(req)) return privateSiteStub(site.siteId, returnPath);

  if (url.pathname === SITE_ACCESS_ROUTE_PATH) {
    const destination = normalizeSiteReturnPath(url.searchParams.get(SITE_ACCESS_RETURN_QUERY_KEY));
    if (url.searchParams.get(SITE_ACCESS_DENIED_QUERY_KEY) === SITE_ACCESS_DENIED_VALUE) {
      return privateSiteStub(site.siteId, destination);
    }
    const token = url.searchParams.get(SITE_ACCESS_TOKEN_QUERY_KEY);
    const grant = token ? verifySiteAccessGrant(secret, token, { host: site.host, siteId: site.siteId }) : null;
    if (!grant) return privateSiteStub(site.siteId, destination);
    const cookie = signSiteAccessCookieValue(secret, {
      siteId: site.siteId,
      userId: grant.userId,
      exp: Date.now() + SITE_ACCESS_COOKIE_TTL_MS,
    });
    return new Response(null, {
      status: 302,
      headers: privateSiteHeaders(
        new Headers({
          Location: destination,
          "Referrer-Policy": "no-referrer",
          "Set-Cookie": buildSiteAccessCookie(req, cookie),
        }),
      ),
    });
  }

  const cookie = readSiteAccessCookie(req);
  if (cookie && verifySiteAccessCookieValue(secret, cookie, { siteId: site.siteId })) {
    if (url.searchParams.get(SITE_ACCESS_RECHECK_QUERY_KEY) === SITE_ACCESS_RECHECK_VALUE) {
      return new Response(null, {
        status: 302,
        headers: privateSiteHeaders(new Headers({ Location: withoutSiteAccessRecheck(url) })),
      });
    }
    return null;
  }
  if (url.searchParams.get(SITE_ACCESS_RECHECK_QUERY_KEY) === SITE_ACCESS_RECHECK_VALUE) {
    return privateSiteStub(site.siteId, returnPath);
  }
  return new Response(null, {
    status: 302,
    headers: privateSiteHeaders(new Headers({ Location: buildSiteAccessHandshakeUrl(site.siteId, returnPath) })),
  });
}

/**
 * Members-only access on a path link. Return paths are site-relative (below
 * `/s/<slug>`); a request is served only with the site's access cookie and the
 * capability segment derived from it. A page load holding the cookie but an
 * absent or stale segment is sent to the current one.
 */
function enforcePathSiteAccess(
  req: Request,
  site: { siteId: string; host: string; pathSite: SitePathRequest },
): Response | null {
  const { siteBasePath, capability, sitePath } = site.pathSite;
  const url = new URL(req.url);
  const inSite = new URL(`${sitePath || "/"}${url.search}`, "https://site.invalid");
  const returnPath = normalizeSiteReturnPath(`${inSite.pathname}${inSite.search}`);
  const secret = siteAccessSecret();
  const redirect = (location: string, cookie?: string) => {
    const headers = new Headers({ Location: location, "Referrer-Policy": "no-referrer" });
    if (cookie) headers.set("Set-Cookie", cookie);
    return new Response(null, { status: 302, headers: privateSiteHeaders(headers) });
  };
  const capabilityPath = (value: string, path: string) => `${siteBasePath}/${SITE_PATH_CAPABILITY_MARK}${value}${path}`;

  if (!capability && sitePath === SITE_ACCESS_ROUTE_PATH) {
    const destination = normalizeSiteReturnPath(url.searchParams.get(SITE_ACCESS_RETURN_QUERY_KEY));
    if (url.searchParams.get(SITE_ACCESS_DENIED_QUERY_KEY) === SITE_ACCESS_DENIED_VALUE) {
      return privateSiteStub(site.siteId, destination);
    }
    const token = url.searchParams.get(SITE_ACCESS_TOKEN_QUERY_KEY);
    const grant = token ? verifySiteAccessGrant(secret, token, { host: site.host, siteId: site.siteId }) : null;
    if (!grant) return privateSiteStub(site.siteId, destination);
    const cookie = signSiteAccessCookieValue(secret, {
      siteId: site.siteId,
      userId: grant.userId,
      exp: Date.now() + SITE_ACCESS_COOKIE_TTL_MS,
    });
    return redirect(
      capabilityPath(sitePathCapability(secret, site.siteId, cookie), destination),
      buildSiteAccessCookie(req, cookie, siteBasePath),
    );
  }

  const recheck = inSite.searchParams.get(SITE_ACCESS_RECHECK_QUERY_KEY) === SITE_ACCESS_RECHECK_VALUE;
  const cookie = readSiteAccessCookie(req, siteBasePath);
  if (cookie && verifySiteAccessCookieValue(secret, cookie, { siteId: site.siteId })) {
    const expected = sitePathCapability(secret, site.siteId, cookie);
    const current = capabilityMatches(capability, expected);
    if (current && !recheck) return null;
    if (!current && !isPageLoad(req)) return privateSiteStub(site.siteId, returnPath);
    return redirect(capabilityPath(expected, withoutSiteAccessRecheck(inSite)));
  }
  if (recheck || !isPageLoad(req)) return privateSiteStub(site.siteId, returnPath);
  return redirect(buildSiteAccessHandshakeUrl(site.siteId, returnPath));
}

export async function resolveSiteAccessHandshake(
  pool: Pick<PgPool, "query">,
  input: { siteId: string | null; returnPath: string | null; ctx: AuthContext; appOrigin: string },
): Promise<Response> {
  if (!input.siteId || !isValidUUID(input.siteId)) return new Response("Not found", { status: 404 });
  const siteRes = await pool.query<{ project_id: string; hostname: string; slug: string }>(
    `SELECT s.project_id, s.slug, sd.hostname
       FROM sites s
       JOIN site_domains sd ON sd.site_id = s.id
      WHERE s.id = $1
        AND s.status <> 'archived'
        AND sd.kind = 'free_subdomain'
        AND sd.status = 'active'
      ORDER BY sd.is_primary DESC, sd.created_at ASC, sd.id ASC
      LIMIT 1`,
    [input.siteId],
  );
  const site = siteRes.rows[0];
  if (!site) return new Response("Not found", { status: 404 });

  const returnPath = normalizeSiteReturnPath(input.returnPath);
  if (!input.ctx.userId) {
    const handshake = new URL(SITE_ACCESS_HANDSHAKE_PUBLIC_PATH, input.appOrigin);
    handshake.searchParams.set(SITE_ACCESS_SITE_QUERY_KEY, input.siteId);
    handshake.searchParams.set(SITE_ACCESS_RETURN_QUERY_KEY, returnPath);
    const login = new URL("/login", input.appOrigin);
    login.searchParams.set("returnTo", `${handshake.pathname}${handshake.search}`);
    return siteAccessRedirect(login.toString());
  }

  const pathOrigin = sitePathLinksOrigin();
  const pathSlug = pathOrigin ? parseVercelAppHost(site.hostname)?.label : undefined;
  const host =
    pathOrigin && pathSlug
      ? new URL(pathOrigin).hostname
      : platformSiteHostForAppOrigin(site.slug, site.hostname, input.appOrigin);
  const destination =
    pathOrigin && pathSlug
      ? new URL(`${SITE_PATH_LINK_PREFIX}${pathSlug}${SITE_ACCESS_ROUTE_PATH}`, pathOrigin)
      : new URL(SITE_ACCESS_ROUTE_PATH, `${parseStudioHost(host) ? "http" : "https"}://${host}`);
  destination.searchParams.set(SITE_ACCESS_RETURN_QUERY_KEY, returnPath);
  const access = await resolveProjectAccess(pool as PgPool, site.project_id, input.ctx);
  if (!access || !accessRoleAllows(access.role, "view")) {
    destination.searchParams.set(SITE_ACCESS_DENIED_QUERY_KEY, SITE_ACCESS_DENIED_VALUE);
    return siteAccessRedirect(destination.toString());
  }

  destination.searchParams.set(
    SITE_ACCESS_TOKEN_QUERY_KEY,
    signSiteAccessGrant(siteAccessSecret(), {
      siteId: input.siteId,
      host,
      userId: input.ctx.userId,
      exp: Date.now() + SITE_ACCESS_GRANT_TTL_MS,
    }),
  );
  return siteAccessRedirect(destination.toString());
}
