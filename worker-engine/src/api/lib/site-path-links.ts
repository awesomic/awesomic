import {
  isReservedStudioSubdomainSlug,
  parseVercelAppHost,
  VERCEL_APP_BASE_DOMAIN,
} from "@/api/lib/site-domain-helpers.ts";

/**
 * Path links for published Sites on a server without the Site root domain's
 * wildcard (`*.<VERCEL_APP_BASE_DOMAIN>`). Such a server (a separate, non-production instance) serves each
 * free Site link on its own app host at `/s/<slug>/...` instead. Custom domains
 * keep their own host either way.
 *
 * `SITE_ROOT_DOMAIN` set to anything keeps the subdomain links. Unset, the mode
 * follows `PUBLIC_APP_URL`: the hosted cloud's own app hosts and local hosts (which
 * have a `.awe` wildcard alias) keep subdomains; any other app origin gets paths.
 */
export const SITE_ROOT_DOMAIN_ENV = "SITE_ROOT_DOMAIN";
export const SITE_PATH_LINK_PREFIX = "/s/";

type Env = Record<string, string | undefined>;

function isSubdomainAppHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname.endsWith(".awe")
  );
}

/** The app origin Sites are served under in path mode, or null when Sites use subdomains. */
export function sitePathLinksOrigin(env: Env = process.env): string | null {
  if (env[SITE_ROOT_DOMAIN_ENV]?.trim()) return null;
  const raw = env.PUBLIC_APP_URL?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  return isSubdomainAppHost(url.hostname) ? null : url.origin;
}

/**
 * The public URL of `pagePath` on a Site hostname. A free `<slug>.<site root>`
 * hostname becomes `<app origin>/s/<slug>/...` in path mode; every other case
 * keeps `https://<hostname>` (the root page without a trailing slash, as before).
 */
export function siteHostUrl(hostname: string, pagePath = "/", env: Env = process.env): string {
  const origin = sitePathLinksOrigin(env);
  const slug = origin ? parseVercelAppHost(hostname)?.label : undefined;
  if (origin && slug) return `${origin}${SITE_PATH_LINK_PREFIX}${slug}${pagePath}`;
  return `https://${hostname}${pagePath === "/" ? "" : pagePath}`;
}

/** Marks the per-viewer access segment of a members-only path link: `/s/<slug>/~<capability>/...`. */
export const SITE_PATH_CAPABILITY_MARK = "~";
const CAPABILITY_RE = /^[A-Za-z0-9_-]{16,64}$/;

export interface SitePathRequest {
  slug: string;
  /** `/s/<slug>`: where the site's own routes (such as the access route) live. */
  siteBasePath: string;
  /** The `~<capability>` segment's value, or null when the address has none. */
  capability: string | null;
  /** `/s/<slug>` or `/s/<slug>/~<capability>`: the prefix every site-relative Location is written under. */
  basePath: string;
  /** The path inside the site; empty for the bare `/s/<slug>` address. */
  sitePath: string;
}

/** Split `/s/<slug>[/~<capability>]/rest` in path mode; null in subdomain mode or for any other path. */
export function parseSitePathRequest(pathname: string, env: Env = process.env): SitePathRequest | null {
  if (!pathname.startsWith(SITE_PATH_LINK_PREFIX) || !sitePathLinksOrigin(env)) return null;
  const rest = pathname.slice(SITE_PATH_LINK_PREFIX.length);
  const slash = rest.indexOf("/");
  const slug = slash === -1 ? rest : rest.slice(0, slash);
  const hostname = parseVercelAppHost(`${slug}.${VERCEL_APP_BASE_DOMAIN}`);
  if (!hostname || hostname.label !== slug || isReservedStudioSubdomainSlug(slug)) return null;
  const siteBasePath = `${SITE_PATH_LINK_PREFIX}${slug}`;
  let sitePath = slash === -1 ? "" : rest.slice(slash);
  let capability: string | null = null;
  if (sitePath.startsWith(`/${SITE_PATH_CAPABILITY_MARK}`)) {
    const end = sitePath.indexOf("/", 1);
    const segment = sitePath.slice(2, end === -1 ? undefined : end);
    if (!CAPABILITY_RE.test(segment)) return null;
    capability = segment;
    sitePath = end === -1 ? "" : sitePath.slice(end);
  }
  const basePath = capability ? `${siteBasePath}/${SITE_PATH_CAPABILITY_MARK}${capability}` : siteBasePath;
  return { slug, siteBasePath, capability, basePath, sitePath };
}

/**
 * Sandbox CSP for everything served on a path link. The site shares the app's
 * origin, so its documents run as an opaque origin: their scripts cannot read
 * the app's storage (the signed-in bearer token) or send its cookies. Reading
 * the site's own files back (`fetch`, module scripts) is then cross-origin,
 * hence the wildcard CORS: it never carries credentials, so a members-only
 * file still needs the viewer's access cookie and capability segment.
 */
export const SITE_PATH_SANDBOX_CSP =
  "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads; frame-ancestors 'none'";

export function applySitePathIsolationHeaders(headers: Headers): Headers {
  headers.set("Content-Security-Policy", SITE_PATH_SANDBOX_CSP);
  headers.set("Access-Control-Allow-Origin", "*");
  // The sandboxed document's own requests are cross-origin to it.
  headers.set("Cross-Origin-Resource-Policy", "cross-origin");
  // A members-only address carries its capability; no Referer may echo it.
  headers.set("Referrer-Policy", "no-referrer");
  return headers;
}
