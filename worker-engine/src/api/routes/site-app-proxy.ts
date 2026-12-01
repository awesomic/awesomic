/**
 * Host-based serving of a RUNNING project app on the project's public domains.
 *
 * A project's free subdomain ({slug}.<sites base domain>) and verified custom
 * domains normally serve the static site publish (sites-helpers.handlePublicSite).
 * When the project has an active runner runtime whose dev server is
 * running, requests to those same domains are proxied to the app instead —
 * the domain is the app's public URL, exactly like static publishing but live.
 * Stopping the app or having no usable runner falls back to the static publish
 * path untouched; a public site never depends on computer availability.
 *
 * Trust model mirrors static publishes: the tenant app runs on its own
 * subdomain/custom-domain origin (Studio's session cookie is `__Host-`-scoped
 * to the root host and never reaches these origins), so responses carry the
 * same header hardening as publicSiteHeaders — NOT the token gateway's
 * opaque-origin CSP sandbox, which would break app storage on a real domain.
 * The preview.route token is minted server-side per request (cached) and only
 * ever travels worker→runner; the visitor never sees it.
 */

import {
  applySiteRobotsHeader,
  hostnameFromSiteSlug,
  isReservedPublicHostname,
  normalizeHostHeader,
  parsePublicSiteHost,
  siteRobotsHeaderValue,
} from "@/api/lib/site-domain-helpers.ts";
import { proxyRunnerPreview, rewriteLocation } from "@/api/routes/runtime-preview-proxy.ts";
import type { PgPool } from "@/db/pool.ts";
import { readProjectRuntimeTarget } from "@/projects/project-runtime-target.ts";
import type { RuntimeRunnerTunnelBroker } from "@/runtime/runner-tunnel.ts";
import { selectRuntimeBackendKind } from "@/runtime/runtime-backend-selection.ts";
import type { RuntimeServerStore } from "@/runtime/runtime-server-store.ts";
import type { RuntimeTokenCache } from "@/runtime/runtime-token-cache.ts";
import type { RuntimeTokenStore } from "@/runtime/runtime-token-store.ts";
import {
  isRunnerRuntimeProvider,
  RUNTIME_PREVIEW_TOKEN_TTL_MS,
  RUNTIME_TOKEN_AUDIENCE_PREVIEW_ROUTE,
} from "@/runtime/runtime-wire.ts";
import {
  enforcePlatformSiteAccess,
  privateSiteHeaders,
  SITE_PLATFORM_ACCESS_PROJECT,
  type SitePlatformAccess,
} from "./site-platform-access.ts";

export interface SiteAppProxyDeps {
  pool: Pick<PgPool, "query">;
  serverStore: Pick<RuntimeServerStore, "getActiveProjectAttachmentWithServer">;
  tokenStore: Pick<RuntimeTokenStore, "issue">;
  /** Shared per-worker token cache so per-request mints don't write a row each. */
  tokenCache?: RuntimeTokenCache;
  tunnelBroker?: Pick<RuntimeRunnerTunnelBroker, "enqueuePreview">;
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}

/**
 * Resolve which project a public hostname belongs to. Same matching rule as
 * handlePublicSite: exact active-domain hostname, or the site slug for
 * free-subdomain rows (covers local-vs-prod base-domain drift).
 *
 * POLICY: unlike static publishes (which require an explicit publish, i.e.
 * `s.status = 'published'`), a RUNNING app is served on the project's domain
 * regardless of site status — matching `s.status <> 'archived'` here is
 * deliberate, because the draft site created by ensureProjectAppHostname
 * exists only to hold the domain. Free domains additionally require an active
 * owning project; custom-domain lifecycle remains independent. Starting the
 * app (the Start button / agent start on a paid project server) IS the publish
 * action for a dynamic app:
 * the panel displays this public URL as the app's address the moment it
 * starts, and stopping the app takes the domain back to the static path.
 */
async function resolveProjectForHost(
  pool: Pick<PgPool, "query">,
  hostname: string,
  slug: string | null,
): Promise<{
  projectId: string;
  siteId: string;
  domainKind: "free_subdomain" | "custom";
  platformAccess: SitePlatformAccess;
  searchIndexing: boolean;
} | null> {
  const res = await pool.query<{
    project_id: string;
    site_id: string;
    domain_kind: "free_subdomain" | "custom";
    platform_access: SitePlatformAccess;
    search_indexing: boolean;
  }>(
    `SELECT s.project_id,
            s.id AS site_id,
            s.platform_access,
            s.search_indexing,
            sd.kind AS domain_kind
       FROM site_domains sd
       JOIN sites s ON s.id = sd.site_id
       JOIN projects p ON p.id = s.project_id
      WHERE (
            lower(sd.hostname) = lower($1)
         OR (
              sd.kind = 'free_subdomain'
          AND s.slug = $2
          AND lower(sd.hostname) = lower($3)
         )
      )
        AND sd.status = 'active'
        AND s.status <> 'archived'
        AND (sd.kind = 'custom' OR p.status = 'active')
      ORDER BY (lower(sd.hostname) = lower($1)) DESC,
               sd.is_primary DESC,
               sd.created_at ASC,
               sd.id ASC,
               s.id ASC
      LIMIT 1`,
    [hostname, slug ?? "", slug ? hostnameFromSiteSlug(slug) : ""],
  );
  const row = res.rows[0];
  return row
    ? {
        projectId: row.project_id,
        siteId: row.site_id,
        domainKind: row.domain_kind,
        platformAccess: row.platform_access,
        searchIndexing: row.search_indexing,
      }
    : null;
}

/** Static-publish header parity (publicSiteHeaders) + dynamic-app passthroughs. */
function siteAppHeaders(upstream: Response, robots: string | null, privatePlatformSite: boolean): Headers {
  const headers = new Headers({
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    // Same framing policy as published static sites on these origins: refuse
    // framing so an Awesomic Studio-branded subdomain can't be wrapped for
    // clickjacking. The in-Studio preview iframe uses the token gateway URL,
    // never the public domain, so this does not affect the panel.
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "frame-ancestors 'none'",
  });
  for (const key of ["content-type", "cache-control", "etag", "last-modified"]) {
    const value = upstream.headers.get(key);
    if (value) headers.set(key, value);
  }
  // Dynamic app responses must never be cached as if they were immutable
  // publish assets — default to no-cache when the app doesn't say otherwise.
  if (!headers.has("cache-control")) headers.set("cache-control", "no-cache");
  // The app's own cookies on its own origin — passthrough is the point. A response that sets
  // one is someone's session, so no shared cache may keep it whatever the app asked for.
  const cookies = upstream.headers.getSetCookie?.() ?? [];
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  const cacheControl = headers.get("cache-control") ?? "";
  if (
    cookies.length > 0 &&
    !/\b(?:private|no-store)\b/i.test(cacheControl) &&
    /\b(?:public|s-maxage|max-age)\b/i.test(cacheControl)
  ) {
    headers.set("cache-control", "private, no-store");
  }
  const location = upstream.headers.get("location");
  // Domain root is the anchor: loopback-absolute self-redirects become
  // root-relative; external redirects pass through untouched.
  if (location) headers.set("location", rewriteLocation(location, ""));
  applySiteRobotsHeader(headers, robots);
  return privatePlatformSite ? privateSiteHeaders(headers) : headers;
}

/**
 * Returns a Response when this request targets a public domain whose project
 * has a RUNNING app on an active runner runtime; null otherwise (caller
 * falls through to static publish serving / API routing).
 */
export function createSiteAppProxyHandler(deps: SiteAppProxyDeps) {
  async function issuePreviewToken(server: { id: string; team_id: string; project_id: string }): Promise<string> {
    const input = {
      audience: RUNTIME_TOKEN_AUDIENCE_PREVIEW_ROUTE,
      teamId: server.team_id,
      serverId: server.id,
      projectId: server.project_id,
      ttlMs: RUNTIME_PREVIEW_TOKEN_TTL_MS,
    };
    if (deps.tokenCache) return deps.tokenCache.getOrIssue(input);
    return (await deps.tokenStore.issue(input)).token;
  }

  return async function handleSiteAppProxy(req: Request): Promise<Response | null> {
    const host = normalizeHostHeader(req.headers.get("host"));
    if (!host) return null;
    if (host === "localhost" || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || isReservedPublicHostname(host)) return null;
    const siteHost = parsePublicSiteHost(req.headers.get("host"));

    const resolvedDomain = await resolveProjectForHost(deps.pool, host, siteHost?.slug ?? null);
    if (!resolvedDomain) return null;
    const privatePlatformSite =
      resolvedDomain.domainKind === "free_subdomain" && resolvedDomain.platformAccess === SITE_PLATFORM_ACCESS_PROJECT;
    if (resolvedDomain.domainKind === "free_subdomain") {
      const accessResponse = enforcePlatformSiteAccess(req, {
        siteId: resolvedDomain.siteId,
        host,
        platformAccess: resolvedDomain.platformAccess,
      });
      if (accessResponse) return accessResponse;
    }

    const activeRuntime = await deps.serverStore.getActiveProjectAttachmentWithServer(resolvedDomain.projectId);
    // Host-based app serving is project-runner-only BY DESIGN
    // (AGENTS.md § Live architecture Vercel-path note): Vercel sandbox workspaces have no
    // attachment row / stable dev-server port to route to, so they fall
    // through to the static publish path here — their preview stays on the
    // token gateway. `useVercelSandbox: false` keeps the selector from ever
    // reporting "vercel" for a project that lacks a runner attachment.
    const backendKind = selectRuntimeBackendKind({
      activeAttachment: activeRuntime,
      useVercelSandbox: false,
      projectTarget: await readProjectRuntimeTarget(deps.pool, resolvedDomain.projectId),
    });
    if (typeof backendKind !== "string") return null;
    if (!isRunnerRuntimeProvider(backendKind) || !activeRuntime) return null;
    // Only route to the app while one is actually tracked as started; otherwise
    // the domain keeps serving the static publish.
    if (!activeRuntime.attachment.dev_server_process_id || !activeRuntime.server.runner_url) return null;

    const robots = siteRobotsHeaderValue(resolvedDomain);
    const token = await issuePreviewToken(activeRuntime.server);
    const url = new URL(req.url);
    const result = await proxyRunnerPreview(
      req,
      {
        server: {
          id: activeRuntime.server.id,
          runner_url: activeRuntime.server.runner_url,
          runner_version: activeRuntime.server.runner_version,
        },
        token,
        path: url.pathname,
        search: url.search,
        port: activeRuntime.attachment.public_port ?? null,
      },
      { tunnelBroker: deps.tunnelBroker, fetchImpl: deps.fetchImpl, timeoutMs: deps.timeoutMs },
    );
    if (!result.ok) {
      // A runner error is never worth caching, on any domain kind.
      if (!result.response.headers.has("Cache-Control")) {
        result.response.headers.set("Cache-Control", "no-cache");
      }
      applySiteRobotsHeader(result.response.headers, robots);
      if (privatePlatformSite) privateSiteHeaders(result.response.headers);
      return result.response;
    }
    return new Response(result.upstream.body, {
      status: result.upstream.status,
      headers: siteAppHeaders(result.upstream, robots, privatePlatformSite),
    });
  };
}
