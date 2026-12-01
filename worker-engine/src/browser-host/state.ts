/**
 * The pure half of a browser's saved state: start-order merging of the
 * person's own session and other members' shared logins (shared last, on their site), tagging of cookies that came from
 * someone else's shared login (never exported, never captured as the person's
 * own login), site matching, and CDP cookie conversion.
 */
import { fitsLocalStorageItem, type HostCookie, type HostLogin, type HostOriginStorage } from "./wire.ts";

/** Most recently visited origins whose local storage is saved besides open tabs. */
const MAX_VISITED_ORIGINS = 50;

function cookieKey(cookie: Pick<HostCookie, "name" | "domain" | "path" | "partitionKey">): string {
  const partition = cookie.partitionKey
    ? `${cookie.partitionKey.topLevelSite}|${cookie.partitionKey.hasCrossSiteAncestor ? 1 : 0}`
    : "";
  return [cookie.name, cookie.domain.toLowerCase(), cookie.path, partition].join("\u0000");
}

/** A shared login's cookies on its own site (the registrable domain and its subdomains); others are dropped. */
export function loginSiteCookies(login: HostLogin): HostCookie[] {
  return login.cookies.filter((cookie) => cookieInSite(cookie.domain, login.site));
}

/**
 * Cookies to set at start, in order: the person's own imported logins, then
 * their own saved session, then other members' project-shared logins LAST —
 * only on each shared login's own site, so a shared login wins there while
 * every other site keeps the person's own cookies. `shared` maps each cookie
 * that is still someone else's to its value (never exported, never captured).
 */
export function startCookies(
  logins: readonly HostLogin[],
  own: readonly HostCookie[],
): { cookies: HostCookie[]; shared: Map<string, string> } {
  const byKey = new Map<string, HostCookie>();
  const put = (cookie: HostCookie) => {
    const key = cookieKey(cookie);
    byKey.delete(key);
    byKey.set(key, cookie);
    return key;
  };
  for (const login of logins) if (!login.shared) for (const cookie of login.cookies) put(cookie);
  for (const cookie of own) put(cookie);
  const shared = sharedCookieTags(logins.filter((login) => login.shared));
  for (const login of logins) if (login.shared) for (const cookie of loginSiteCookies(login)) put(cookie);
  return { cookies: [...byKey.values()], shared };
}

/** Tags (key → value) for the site-scoped cookies of other members' shared logins; later logins win. */
export function sharedCookieTags(logins: readonly HostLogin[]): Map<string, string> {
  const shared = new Map<string, string>();
  for (const login of logins) for (const cookie of loginSiteCookies(login)) shared.set(cookieKey(cookie), cookie.value);
  return shared;
}

/** True while a cookie still holds the value someone else's shared login put there. */
export function isSharedCookie(cookie: HostCookie, shared: ReadonlyMap<string, string>): boolean {
  return shared.get(cookieKey(cookie)) === cookie.value;
}

/** The person's own cookies: drops those still carrying a shared login's value. */
export function ownCookies(cookies: readonly HostCookie[], shared: ReadonlyMap<string, string>): HostCookie[] {
  return cookies.filter((cookie) => !isSharedCookie(cookie, shared));
}

/** A host name compared by name: lowercase, without the leading cookie dot or the trailing FQDN dot. */
function bareHost(name: string): string {
  return name.toLowerCase().replace(/^\./, "").replace(/\.$/, "");
}

/** Whether a cookie domain belongs to `site` (the site itself or a subdomain). */
export function cookieInSite(domain: string, site: string): boolean {
  const host = bareHost(domain);
  const bare = bareHost(site);
  return host === bare || host.endsWith(`.${bare}`);
}

const BLOCK_RULE_RE = /^MAP (\*\.)?([^\s*]+) ~NOTFOUND$/;

/**
 * Whether the browser's resolver rules keep `host` out (`MAP <host> ~NOTFOUND`,
 * `MAP *.<domain> ~NOTFOUND` for every subdomain), compared case-insensitively
 * and with or without the trailing FQDN dot, as Chrome resolves them.
 */
export function hostBlockedByRules(host: string, rules: readonly string[]): boolean {
  const name = bareHost(host);
  if (!name) return false;
  for (const rule of rules) {
    const match = BLOCK_RULE_RE.exec(rule);
    if (!match?.[2]) continue;
    const pattern = bareHost(match[2]);
    if (match[1] ? name.endsWith(`.${pattern}`) : name === pattern) return true;
  }
  return false;
}

/** The web host of `url` when the resolver rules block it (as shown to people), else null. */
export function blockedHostOf(url: string, rules: readonly string[]): string | null {
  if (!webOrigin(url)) return null;
  const host = new URL(url).hostname;
  return hostBlockedByRules(host, rules) ? bareHost(host) : null;
}

/** Whether an origin belongs to `site`. */
export function originInSite(origin: string, site: string): boolean {
  try {
    return cookieInSite(new URL(origin).hostname, site);
  } catch {
    // Saved origins are validated on the way in; anything unparsable is no site's.
    return false;
  }
}

/**
 * CDP `CookieParam` for `Storage.setCookies`. A host-only cookie (no leading
 * dot) is set by URL so it stays host-only (and `__Host-` cookies stay valid).
 */
export function cdpCookieParam(cookie: HostCookie): Record<string, unknown> {
  const param: Record<string, unknown> = {
    name: cookie.name,
    value: cookie.value,
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
  };
  if (cookie.domain.startsWith(".")) param.domain = cookie.domain;
  else param.url = `${cookie.secure ? "https" : "http"}://${cookie.domain}${cookie.path}`;
  if (cookie.expires !== undefined) param.expires = cookie.expires;
  if (cookie.sameSite) param.sameSite = cookie.sameSite;
  if (cookie.partitionKey) param.partitionKey = cookie.partitionKey;
  return param;
}

/** A cookie as CDP `Storage.getCookies` reports it, or null when malformed. */
export function fromCdpCookie(raw: unknown): HostCookie | null {
  if (typeof raw !== "object" || raw === null) return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.name !== "string" || typeof c.value !== "string" || typeof c.domain !== "string") return null;
  const cookie: HostCookie = {
    name: c.name,
    value: c.value,
    domain: c.domain.toLowerCase(),
    path: typeof c.path === "string" ? c.path : "/",
    httpOnly: c.httpOnly === true,
    secure: c.secure === true,
  };
  if (c.session !== true && typeof c.expires === "number" && c.expires > 0) cookie.expires = c.expires;
  if (c.sameSite === "Strict" || c.sameSite === "Lax" || c.sameSite === "None") cookie.sameSite = c.sameSite;
  const key = c.partitionKey;
  if (typeof key === "object" && key !== null) {
    const k = key as Record<string, unknown>;
    if (typeof k.topLevelSite === "string") {
      cookie.partitionKey = { topLevelSite: k.topLevelSite, hasCrossSiteAncestor: k.hasCrossSiteAncestor === true };
    }
  }
  return cookie;
}

/** http(s) origin of a URL, or null for anything else (about:blank, data:, chrome:). */
export function webOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    // A tab's URL comes from Chrome; an unparsable one simply has no web origin.
    return null;
  }
}

/**
 * A page the host may adopt, stream and keep as a tab: a web page, a blank
 * tab (Chrome reports a new one as "" or about:blank), or Chrome's network
 * error page (a mistyped or blocked host lands there and stays a tab). Every
 * other scheme — chrome://, devtools://, chrome-extension://, file://,
 * view-source:, data:, blob: — is closed instead.
 */
export function isShowableTabUrl(url: string): boolean {
  if (url === "" || url === "chrome-error://chromewebdata/" || /^about:blank(?:[?#]|$)/.test(url)) return true;
  return webOrigin(url) !== null;
}

/** Most-recent-first set of visited origins, capped. */
export class VisitedOrigins {
  private readonly order: string[] = [];

  constructor(private readonly cap = MAX_VISITED_ORIGINS) {}

  visit(origin: string): void {
    const index = this.order.indexOf(origin);
    if (index !== -1) this.order.splice(index, 1);
    this.order.unshift(origin);
    if (this.order.length > this.cap) this.order.length = this.cap;
  }

  forget(predicate: (origin: string) => boolean): void {
    for (let i = this.order.length - 1; i >= 0; i -= 1) {
      const origin = this.order[i];
      if (origin !== undefined && predicate(origin)) this.order.splice(i, 1);
    }
  }

  list(): string[] {
    return [...this.order];
  }
}

/**
 * Local storage to export: live items for open-tab origins, the last known
 * items for other recently visited origins. Items over the size limit (a site cache
 * blob) are left out: they would not restore.
 */
export function exportLocalStorage(
  live: ReadonlyMap<string, Array<[string, string]>>,
  cached: ReadonlyMap<string, Array<[string, string]>>,
  visited: readonly string[],
): HostOriginStorage[] {
  const out: HostOriginStorage[] = [];
  const seen = new Set<string>();
  const keep = (origin: string, items: ReadonlyArray<[string, string]> | undefined) => {
    const kept = (items ?? []).filter(([key, value]) => fitsLocalStorageItem(key, value));
    if (kept.length) out.push({ origin, items: kept });
  };
  for (const [origin, items] of live) {
    seen.add(origin);
    keep(origin, items);
  }
  for (const origin of visited) {
    if (seen.has(origin)) continue;
    seen.add(origin);
    keep(origin, cached.get(origin));
  }
  return out;
}
