import { createHash } from "node:crypto";
import type { SitePlatformAccess } from "@/api/routes/site-platform-access.ts";
import { sitesBaseDomain } from "@/shared/config.ts";
import { ValidationError } from "@/shared/errors.ts";
import { instanceDefaults } from "@/shared/instance-defaults.ts";

// Every site host derives from this instance's sites base domain (`SITES_BASE_DOMAIN`, else
// `instance-defaults.ts`), read once at module load; no other file names a sites domain.
export const VERCEL_APP_BASE_DOMAIN = sitesBaseDomain();
export const PLATFORM_SITE_ROBOTS_HEADER_VALUE = "noindex, nofollow, noarchive";
/**
 * Sent on an Awesomic address the owner opened to search engines. The worker
 * must still send a value there: the Caddy edge adds the noindex default to
 * every response under the sites base domain that carries no X-Robots-Tag of its own.
 */
export const INDEXABLE_SITE_ROBOTS_HEADER_VALUE = "all";

/**
 * The one search-indexing decision for a served Site response. Returns the
 * X-Robots-Tag value to send, or null for none.
 * - custom domain: always indexable — the owner's own address, served publicly
 *   (platform access gates only the Awesomic address).
 * - Awesomic address: indexable only when it is open to anyone AND the owner
 *   turned search indexing on; a members-only site is never indexed.
 * Admits named enum members only, so any new kind or access value is noindex.
 */
export function siteRobotsHeaderValue(input: {
  domainKind: "free_subdomain" | "custom";
  searchIndexing: boolean;
  platformAccess: SitePlatformAccess;
}): string | null {
  if (input.domainKind === "custom") return null;
  if (input.domainKind === "free_subdomain" && input.platformAccess === "public" && input.searchIndexing === true) {
    return INDEXABLE_SITE_ROBOTS_HEADER_VALUE;
  }
  return PLATFORM_SITE_ROBOTS_HEADER_VALUE;
}

/** Writes the siteRobotsHeaderValue decision onto response headers. */
export function applySiteRobotsHeader(headers: Headers, value: string | null): Headers {
  if (value) headers.set("X-Robots-Tag", value);
  else headers.delete("X-Robots-Tag");
  return headers;
}
const PUBLIC_SITE_BASE_DOMAIN = VERCEL_APP_BASE_DOMAIN;
const LEGACY_PUBLIC_SITE_BASE_DOMAIN = instanceDefaults.legacySiteBaseDomain;
export const LOCAL_SITE_BASE_DOMAIN = instanceDefaults.localSiteBaseDomain;
const PUBLIC_SITE_DNS_TARGET = instanceDefaults.sitesDnsTarget;
// An empty legacy or local domain (the open-source defaults) means no such suffix.
const LEGACY_SITE_HOST_SUFFIX = LEGACY_PUBLIC_SITE_BASE_DOMAIN ? `.${LEGACY_PUBLIC_SITE_BASE_DOMAIN}` : null;
const LOCAL_SITE_HOST_SUFFIX = LOCAL_SITE_BASE_DOMAIN ? `.${LOCAL_SITE_BASE_DOMAIN}` : null;
const STUDIO_HOST_SUFFIXES = [LEGACY_SITE_HOST_SUFFIX, LOCAL_SITE_HOST_SUFFIX].filter(
  (suffix): suffix is string => suffix !== null,
);
const VERCEL_APP_HOST_SUFFIX = `.${VERCEL_APP_BASE_DOMAIN}`;
// Only actual Studio-owned/infrastructure words belong here. Everything else
// under a public Site wildcard is an ordinary tenant free-subdomain slug (prod
// incident 2026-07-02: reserving "try" 404'd an existing tenant's landing
// page — it was never a Studio-owned route, just a customer's slug).
const RESERVED_STUDIO_SUBDOMAIN_SLUGS = new Set([
  "www",
  "app",
  "api",
  "admin",
  "studio",
  "dashboard",
  "auth",
  "login",
  "signup",
  "billing",
  "settings",
  "mail",
  "smtp",
  "ftp",
  "ssh",
  "cdn",
  "static",
  "assets",
  "media",
  "status",
  "support",
  "help",
  "docs",
  "preview",
  "publish",
  "releases",
  "sites",
  "artifacts",
  "files",
  "uploads",
  "health",
  "metrics",
  "gateway",
  "awesomic",
  "somic",
]);
// This instance's own application origins (`instance-defaults.ts`). They sit BESIDE the base
// domain rather than under it, so the STUDIO_HOST_SUFFIXES rule never covers them — the
// suffixes carry a leading dot, so an app host is not a subdomain of the legacy site domain.
// Each one has to be named in `blockedCustomHosts` or `appOriginHosts`.
const BLOCKED_CUSTOM_HOSTS = new Set(
  [
    PUBLIC_SITE_BASE_DOMAIN,
    LOCAL_SITE_BASE_DOMAIN,
    PUBLIC_SITE_DNS_TARGET,
    ...instanceDefaults.appOriginHosts,
    ...instanceDefaults.blockedCustomHosts,
  ].filter(Boolean),
);

/**
 * Hosts that can never resolve to a tenant site (Studio's own origins). Cheap
 * pre-DB guard for host-routed public serving: API traffic on the root domain
 * must not pay a site/runtime lookup.
 */
export function isReservedPublicHostname(hostname: string): boolean {
  const normalized = normalizeHostHeader(hostname);
  if (!normalized) return false;
  if (BLOCKED_CUSTOM_HOSTS.has(normalized)) return true;
  const slug = parseVercelAppHost(normalized)?.label ?? studioSubdomainSlug(normalized);
  return slug !== null && isReservedStudioSubdomainSlug(slug);
}

export function isReservedStudioSubdomainSlug(raw: string): boolean {
  return RESERVED_STUDIO_SUBDOMAIN_SLUGS.has(raw.trim().toLowerCase());
}

export function normalizeHostHeader(hostHeader: string | null): string | null {
  if (!hostHeader) return null;
  return hostHeader.toLowerCase().split(":")[0]?.replace(/\.$/, "") || null;
}

/** Strict parser for disposable public app hosts. Only one lowercase LDH label
 * is accepted before the sites base domain; ports, paths, unicode and extra labels are
 * rejected. Host matching is case-insensitive but the returned hostname is
 * canonical lowercase.
 */
export function parseVercelAppHost(hostHeader: string | null): { hostname: string; label: string } | null {
  if (!hostHeader) return null;
  const raw = hostHeader.trim();
  if (!raw || raw.includes("://") || raw.includes("/") || raw.includes(":")) return null;
  const host = raw.toLowerCase().replace(/\.$/, "");
  if (!host.endsWith(VERCEL_APP_HOST_SUFFIX)) return null;
  const label = host.slice(0, -VERCEL_APP_HOST_SUFFIX.length);
  if (!label || label.includes(".") || label.length > 63) return null;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return null;
  return { hostname: `${label}${VERCEL_APP_HOST_SUFFIX}`, label };
}
/**
 * True for any strict subdomain — reserved, nested or unknown — of a published-site
 * base (the sites base domain, the legacy and the local-dev site domains of
 * `instance-defaults.ts`). Such a host serves user HTML only: it must never reach the
 * Studio API. The base hosts themselves are not matched, so an app served on the legacy
 * site domain itself is unaffected.
 */
export function isUnderSitesBaseDomain(hostHeader: string | null): boolean {
  const host = normalizeHostHeader(hostHeader);
  if (!host) return false;
  return [VERCEL_APP_HOST_SUFFIX, ...STUDIO_HOST_SUFFIXES].some(
    (suffix) => host.endsWith(suffix) && host.length > suffix.length,
  );
}

export function vercelAppPublicUrl(hostname: string): string {
  const parsed = parseVercelAppHost(hostname);
  if (!parsed) throw new ValidationError("invalid disposable app hostname");
  return `https://${parsed.hostname}/`;
}

/** The local-dev Site alias (`<slug>.<localSiteBaseDomain>`). Never the legacy suffix. */
export function parseStudioHost(hostHeader: string | null): { hostname: string; slug: string } | null {
  const host = normalizeHostHeader(hostHeader);
  if (!host) return null;
  if (isReservedPublicHostname(host)) return null;
  const slug = subdomainLabel(host, LOCAL_SITE_HOST_SUFFIX);
  if (!slug) return null;
  return { hostname: host, slug };
}

/** Parse the canonical public Site host plus the local-dev alias.
 * Reserved infrastructure labels stay outside tenant Site routing. Every
 * other syntactically valid one-label host under the sites base domain is
 * returned so the public Site dispatcher can fail unknown branded hosts closed
 * after the disposable runtime lookup has declined them. A host under the
 * legacy site domain is never a Site host: see `legacySiteRedirectUrl`.
 */
export function parsePublicSiteHost(hostHeader: string | null): { hostname: string; slug: string } | null {
  const branded = parseVercelAppHost(hostHeader);
  if (branded && !isReservedStudioSubdomainSlug(branded.label)) {
    return { hostname: branded.hostname, slug: branded.label };
  }
  return parseStudioHost(hostHeader);
}

/**
 * Where a legacy `<slug>.<legacySiteBaseDomain>` Site request now lives, or null
 * for any other host. User HTML must never be served there: that suffix shares
 * a parent domain with the Studio app, so a page's scripts could set cookies
 * the app reads. The same path and query move to the canonical sites base domain.
 */
export function legacySiteRedirectUrl(hostHeader: string | null, url: URL): string | null {
  const host = normalizeHostHeader(hostHeader);
  if (!host || isReservedPublicHostname(host)) return null;
  const slug = subdomainLabel(host, LEGACY_SITE_HOST_SUFFIX);
  const canonical = slug ? parseVercelAppHost(hostnameFromSiteSlug(slug)) : null;
  return canonical ? `https://${canonical.hostname}${url.pathname}${url.search}` : null;
}

function studioSubdomainSlug(host: string): string | null {
  for (const suffix of STUDIO_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) return subdomainLabel(host, suffix);
  }
  return null;
}

/** The single label in front of `suffix`, or null for the bare suffix, other hosts, and nested labels. */
function subdomainLabel(host: string, suffix: string | null): string | null {
  if (!suffix || !host.endsWith(suffix) || host.length <= suffix.length) return null;
  const label = host.slice(0, -suffix.length);
  return label.includes(".") ? null : label;
}

export function hostnameFromSiteSlug(slug: string): string {
  return `${slug}.${PUBLIC_SITE_BASE_DOMAIN}`;
}

/** Keep a DB-derived Site slug on the local Site wildcard when Studio itself is local. */
export function platformSiteHostForAppOrigin(slug: string, canonicalHostname: string, appOrigin: string): string {
  const appHost = new URL(appOrigin).hostname;
  const localApp = appHost === "localhost" || appHost === "127.0.0.1" || appHost === "::1" || appHost.endsWith(".awe");
  return localApp && LOCAL_SITE_BASE_DOMAIN ? `${slug}.${LOCAL_SITE_BASE_DOMAIN}` : canonicalHostname;
}

export function validateCustomHostname(raw: unknown): string {
  if (typeof raw !== "string") throw new ValidationError("hostname must be a string");
  const hostname = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!hostname) throw new ValidationError("hostname is required");
  if (hostname.includes("://") || hostname.includes("/") || hostname.includes(":")) {
    throw new ValidationError("hostname must be a bare domain, not a URL");
  }
  if (hostname.length > 253) throw new ValidationError("hostname is too long");
  if (
    hostname === "localhost" ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) ||
    hostname.includes("[") ||
    hostname.includes("]")
  ) {
    throw new ValidationError("hostname must be a public domain");
  }
  if (
    BLOCKED_CUSTOM_HOSTS.has(hostname) ||
    STUDIO_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix)) ||
    hostname === VERCEL_APP_BASE_DOMAIN ||
    hostname.endsWith(VERCEL_APP_HOST_SUFFIX)
  ) {
    throw new ValidationError("hostname is reserved for Awesomic Studio");
  }

  const labels = hostname.split(".");
  if (labels.length < 2) throw new ValidationError("hostname must include a public suffix");
  for (const label of labels) {
    if (label.length < 1 || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) {
      throw new ValidationError("hostname contains an invalid label");
    }
  }
  return hostname;
}

export function domainVerificationToken(domainId: string): string {
  const digest = createHash("sha256").update(`somic-site-domain:${domainId}`).digest("hex").slice(0, 32);
  return `somic-site=${digest}`;
}

export function domainDnsInstructions(hostname: string, domainId: string) {
  return {
    dns_target: PUBLIC_SITE_DNS_TARGET,
    txt_name: `_somic.${hostname}`,
    txt_value: domainVerificationToken(domainId),
  };
}
