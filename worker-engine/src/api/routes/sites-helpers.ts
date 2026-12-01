import { randomUUID } from "node:crypto";
import type { resolveTxt } from "node:dns/promises";
import { parseByteRange } from "@/api/lib/http-range.ts";
import { findSiteFallbackFile, isExtensionlessSitePath, readStoredSiteConfig } from "@/api/lib/site-config.ts";
import {
  applySiteRobotsHeader,
  domainDnsInstructions,
  domainVerificationToken,
  hostnameFromSiteSlug,
  isReservedPublicHostname,
  legacySiteRedirectUrl,
  normalizeHostHeader,
  PLATFORM_SITE_ROBOTS_HEADER_VALUE,
  parsePublicSiteHost,
  parseVercelAppHost,
  siteRobotsHeaderValue,
} from "@/api/lib/site-domain-helpers.ts";
import {
  applySitePathIsolationHeaders,
  parseSitePathRequest,
  type SitePathRequest,
  siteHostUrl,
  sitePathLinksOrigin,
} from "@/api/lib/site-path-links.ts";
import { classifySitePublishFailure } from "@/api/lib/site-publish-failure-reason.ts";
import {
  assertProjectFile,
  resolveProjectHtmlFileByPath,
  type SitePublishSourceFileRow,
} from "@/api/lib/site-publish-source-files.ts";
import { slugifySiteName } from "@/api/lib/site-slug-helpers.ts";
import type { PgPool } from "@/db/pool.ts";
import type { CustomHostnameRegistry } from "@/integrations/cloudflare-custom-hostnames.ts";
import { accessRoleAllows, type ProjectAccessRole } from "@/projects/collaboration.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import { getStorageDriver, type StorageDriver } from "@/storage/index.ts";
import {
  enforcePlatformSiteAccess,
  privateSiteHeaders,
  SITE_PLATFORM_ACCESS_PROJECT,
  SITE_PLATFORM_CACHE_CONTROL,
  type SitePlatformAccess,
} from "./site-platform-access.ts";

const log = createLogger("sites-helpers");

export interface SiteRow {
  id: string;
  project_id: string;
  root_file_id: string | null;
  name: string;
  slug: string;
  description: string | null;
  status: "draft" | "published" | "publish_failed" | "unpublished" | "archived";
  homepage_path: string;
  publish_root: string | null;
  search_indexing: boolean;
  platform_access: SitePlatformAccess;
  active_publish_id: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  default_hostname: string | null;
  primary_domain: string | null;
  page_count: number | string | null;
  domain_count: number | string | null;
  last_published_at: string | null;
  /** Status of the most recent publish ATTEMPT, which may have failed. */
  last_attempt_status: string | null;
  /** Raw `site_publishes.error` for that attempt. Never serialized as-is. */
  last_attempt_error: string | null;
}

export interface SitePageRow {
  id: string;
  site_id: string;
  slug: string;
  path: string;
  title: string;
  source_run_id: string | null;
  source_phase: string | null;
  html_storage_path: string | null;
  status: "ready" | "missing" | "archived";
  sort_order: number;
  metadata: unknown;
  created_at: string;
  updated_at: string;
}

export interface SiteDomainRow {
  id: string;
  site_id: string;
  hostname: string;
  kind: "free_subdomain" | "custom";
  status: "pending" | "active" | "disabled";
  is_primary: boolean;
  created_at: string;
  updated_at: string;
}

export interface SitePublishRow {
  id: string;
  site_id: string;
  source_kind: "run_artifact" | "project_file";
  source_run_id: string | null;
  source_artifact_file_id: string | null;
  source_phase: string | null;
  status: "pending" | "publishing" | "published" | "failed" | "superseded";
  storage_prefix: string | null;
  error: string | null;
  created_by: string | null;
  created_at: string;
  published_at: string | null;
}

export interface SitesRouteOptions {
  resolveTxt?: typeof resolveTxt;
  storage?: StorageDriver;
  /** Registers client custom domains on Cloudflare; null means custom domains cannot be connected here. */
  customHostnames?: CustomHostnameRegistry | null;
}

export type SourceFileRow = SitePublishSourceFileRow;
export { assertProjectFile, resolveProjectHtmlFileByPath };

export function isStudioHost(hostHeader: string | null): boolean {
  return parsePublicSiteHost(hostHeader) !== null;
}

export function validateUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !/^[a-f0-9-]{36}$/.test(raw)) {
    throw new ValidationError(`${field} must be a UUID`);
  }
  return raw;
}

export function validateOptionalUuid(raw: unknown, field: string): string | null {
  if (raw == null) return null;
  return validateUuid(raw, field);
}

export function validateName(raw: unknown): string {
  if (typeof raw !== "string") throw new ValidationError("name must be a string");
  const trimmed = raw.trim();
  if (trimmed.length < 1) throw new ValidationError("name must be non-empty");
  if (trimmed.length > 160) throw new ValidationError("name must be ≤160 characters");
  return trimmed;
}

export function validateDescription(raw: unknown): string | null {
  if (raw == null) return null;
  if (typeof raw !== "string") throw new ValidationError("description must be a string or null");
  const trimmed = raw.trim();
  if (trimmed.length > 500) throw new ValidationError("description must be ≤500 characters");
  return trimmed || null;
}

export function validateHomepagePath(raw: unknown): string {
  if (raw == null) return "/";
  if (typeof raw !== "string") throw new ValidationError("homepage_path must be a string");
  return normalizePublicPath(raw);
}

export function normalizePublicPath(raw: string): string {
  const value = raw.trim() || "/";
  if (!value.startsWith("/")) throw new ValidationError("path must start with /");
  if (value.includes("\0") || value.includes("\\") || value.split("/").includes("..")) {
    throw new ValidationError("path is invalid");
  }
  if (value.length > 200) throw new ValidationError("path must be ≤200 characters");
  if (value === "/") return "/";
  return value.replace(/\/+/g, "/").replace(/\/$/, "");
}

export function toJsonObject(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return typeof raw === "object" ? (raw as Record<string, unknown>) : {};
}

export function serializeSite(row: SiteRow, projectRole: ProjectAccessRole) {
  const defaultUrl = row.default_hostname ? siteHostUrl(row.default_hostname) : null;
  const publishedUrl = row.primary_domain && row.active_publish_id ? siteHostUrl(row.primary_domain) : null;
  const canPublish = Boolean(row.root_file_id) && accessRoleAllows(projectRole, "edit");
  return {
    id: row.id,
    project_id: row.project_id,
    root_file_id: row.root_file_id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    status: row.status,
    homepage_path: row.homepage_path,
    publish_root: row.publish_root,
    search_indexing: row.search_indexing,
    platform_access: row.platform_access,
    active_publish_id: row.active_publish_id,
    default_hostname: row.default_hostname,
    preview_url: defaultUrl,
    published_url: publishedUrl,
    primary_domain: row.primary_domain,
    page_count: Number(row.page_count ?? 0),
    domain_count: Number(row.domain_count ?? 0),
    current_user_can_publish: canPublish,
    last_published_at: row.last_published_at,
    // The reason travels as a closed code, never the raw column: it carries
    // customer file names and infrastructure text. `null` whenever the latest
    // attempt did not fail, so a live site shows no stale failure.
    last_publish_failure:
      row.last_attempt_status === "failed" ? classifySitePublishFailure(row.last_attempt_error) : null,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function serializePage(row: SitePageRow) {
  return {
    id: row.id,
    site_id: row.site_id,
    slug: row.slug,
    path: row.path,
    title: row.title,
    source_run_id: row.source_run_id,
    source_phase: row.source_phase,
    html_storage_path: row.html_storage_path,
    status: row.status,
    sort_order: row.sort_order,
    metadata: toJsonObject(row.metadata),
    published_at: null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function serializeDomain(row: SiteDomainRow) {
  const dns = row.kind === "custom" ? domainDnsInstructions(row.hostname, row.id) : null;
  return {
    id: row.id,
    site_id: row.site_id,
    hostname: row.hostname,
    kind: row.kind,
    status: row.status,
    is_primary: row.is_primary,
    url: `https://${row.hostname}`,
    verification_token: row.kind === "custom" ? domainVerificationToken(row.id) : null,
    dns_target: dns?.dns_target ?? null,
    txt_name: dns?.txt_name ?? null,
    txt_value: dns?.txt_value ?? null,
    verified_at: row.status === "active" ? row.updated_at : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function serializePublish(row: SitePublishRow) {
  return {
    id: row.id,
    site_id: row.site_id,
    source_kind: row.source_kind,
    source_run_id: row.source_run_id,
    source_artifact_file_id: row.source_artifact_file_id,
    source_phase: row.source_phase,
    status: row.status,
    storage_prefix: row.storage_prefix,
    error: row.error,
    created_by: row.created_by,
    created_at: row.created_at,
    published_at: row.published_at,
  };
}

export async function nextAvailableSlug(pool: PgPool, desired: string): Promise<string> {
  const base = slugifySiteName(desired);
  for (let i = 0; i < 50; i++) {
    const candidate = i === 0 ? base : `${base.slice(0, Math.max(3, 60 - String(i).length))}-${i + 1}`;
    const hostname = hostnameFromSiteSlug(candidate);
    const existing = await pool.query(
      `SELECT 1
         WHERE EXISTS (
           SELECT 1 FROM site_domains WHERE lower(hostname) = lower($1)
         ) OR EXISTS (
           SELECT 1 FROM vercel_app_domains WHERE lower(hostname) = lower($1)
         )
         LIMIT 1`,
      [hostname],
    );
    if (existing.rows.length === 0) return candidate;
  }
  return `${base.slice(0, 54)}-${randomUUID().slice(0, 8)}`;
}

export async function loadSiteForProject(pool: PgPool, projectId: string, siteId: string): Promise<SiteRow | null> {
  const res = await pool.query<SiteRow>(
    `SELECT s.*,
            d.hostname AS default_hostname,
            COALESCE(primary_domain.hostname, d.hostname) AS primary_domain,
            (SELECT COUNT(*)::int FROM site_pages WHERE site_id = s.id AND status <> 'archived') AS page_count,
            (SELECT COUNT(*)::int FROM site_domains WHERE site_id = s.id AND status <> 'disabled') AS domain_count,
            last_attempt.status AS last_attempt_status,
            last_attempt.error AS last_attempt_error,
            active_publish.published_at AS last_published_at
       FROM sites s
       LEFT JOIN site_domains d
         ON d.site_id = s.id
        AND d.kind = 'free_subdomain'
        AND d.is_primary = TRUE
       LEFT JOIN site_domains primary_domain
         ON primary_domain.site_id = s.id
        AND primary_domain.is_primary = TRUE
        AND primary_domain.status = 'active'
       LEFT JOIN site_publishes active_publish
         ON active_publish.id = s.active_publish_id
       LEFT JOIN LATERAL (
         SELECT sp.status, sp.error
           FROM site_publishes sp
          WHERE sp.site_id = s.id
          ORDER BY sp.created_at DESC
          LIMIT 1
       ) last_attempt ON TRUE
      WHERE s.id = $1
        AND s.project_id = $2`,
    [siteId, projectId],
  );
  return res.rows[0] ?? null;
}

/** Session-free query shared by the Sites API and agent-owned site tools. */
export async function listSitesForProject(pool: PgPool, projectId: string): Promise<SiteRow[]> {
  const res = await pool.query<SiteRow>(
    `SELECT s.*, d.hostname AS default_hostname,
            COALESCE(primary_domain.hostname, d.hostname) AS primary_domain,
            (SELECT COUNT(*)::int FROM site_pages WHERE site_id = s.id AND status <> 'archived') AS page_count,
            (SELECT COUNT(*)::int FROM site_domains WHERE site_id = s.id AND status <> 'disabled') AS domain_count,
            last_attempt.status AS last_attempt_status,
            last_attempt.error AS last_attempt_error,
            active_publish.published_at AS last_published_at
       FROM sites s
       LEFT JOIN site_domains d ON d.site_id = s.id AND d.kind = 'free_subdomain' AND d.is_primary = TRUE
       LEFT JOIN site_domains primary_domain ON primary_domain.site_id = s.id AND primary_domain.is_primary = TRUE AND primary_domain.status = 'active'
       LEFT JOIN site_publishes active_publish ON active_publish.id = s.active_publish_id
       LEFT JOIN LATERAL (
         SELECT sp.status, sp.error
           FROM site_publishes sp
          WHERE sp.site_id = s.id
          ORDER BY sp.created_at DESC
          LIMIT 1
       ) last_attempt ON TRUE
      WHERE s.project_id = $1 AND s.status <> 'archived'
      ORDER BY s.updated_at DESC`,
    [projectId],
  );
  return res.rows;
}

type SiteMutationQueryable = Pick<PgPool, "query">;

/** True when any of these sites has a custom domain that is not disabled. */
export async function hasActiveCustomDomain(
  queryable: SiteMutationQueryable,
  siteIds: readonly string[],
): Promise<boolean> {
  const res = await queryable.query<{ present: boolean }>(
    `SELECT EXISTS(
       SELECT 1 FROM site_domains WHERE site_id = ANY($1::uuid[]) AND kind = 'custom' AND status <> 'disabled'
     ) AS present`,
    [siteIds],
  );
  return Boolean(res.rows[0]?.present);
}

/** Tells the agent why it cannot change a custom-domain site and what the user does instead. */
export const SITE_CUSTOM_DOMAIN_REFUSAL =
  "agent site changes are unavailable while a custom domain is active: the user adds or changes pages in project Settings → Domains & Pages and publishes from Settings → Publishing";

export async function assertSiteHasNoActiveCustomDomain(
  queryable: SiteMutationQueryable,
  siteId: string,
): Promise<void> {
  if (await hasActiveCustomDomain(queryable, [siteId])) throw new ValidationError(SITE_CUSTOM_DOMAIN_REFUSAL);
}

/**
 * Shared row lock for every custom-domain mutation and agent page write. A
 * caller must hold its surrounding transaction through the dependent write.
 */
export async function lockSiteMutationBoundary(
  queryable: SiteMutationQueryable,
  projectId: string,
  siteId: string,
): Promise<void> {
  const locked = await queryable.query<{ id: string }>(
    `SELECT id FROM sites WHERE id = $1 AND project_id = $2 AND status <> 'archived' FOR UPDATE`,
    [siteId, projectId],
  );
  if (!locked.rows[0]) throw new NotFoundError("site", siteId);
}

export async function upsertSitePageForAgent(
  pool: PgPool,
  args: { projectId: string; siteId: string; fileId: string; path: string; title?: string },
): Promise<SitePageRow> {
  const file = await assertProjectFile(pool, args.projectId, args.fileId);
  if (!file.storage_path) throw new ValidationError("source artifact has no storage path");
  const path = normalizePublicPath(args.path);
  const metadata = toJsonObject(file.metadata);
  const phase = typeof metadata.artifactPhase === "string" ? metadata.artifactPhase : null;
  const title = args.title?.trim() || (path === "/" ? "Home" : file.name.replace(/\.html$/i, ""));
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockSiteMutationBoundary(client, args.projectId, args.siteId);
    await assertSiteHasNoActiveCustomDomain(client, args.siteId);
    const res = await client.query<SitePageRow>(
      `INSERT INTO site_pages (site_id, slug, path, title, source_run_id, source_phase, html_storage_path, status, sort_order, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'ready', COALESCE((SELECT MAX(sort_order) + 1 FROM site_pages WHERE site_id = $1), 0), jsonb_build_object('source_file_id', $8::text))
     ON CONFLICT (site_id, path) DO UPDATE SET slug = EXCLUDED.slug, title = CASE WHEN $9::boolean THEN EXCLUDED.title ELSE site_pages.title END,
       source_run_id = EXCLUDED.source_run_id, source_phase = EXCLUDED.source_phase, html_storage_path = EXCLUDED.html_storage_path,
       status = 'ready', metadata = coalesce(site_pages.metadata, '{}'::jsonb) || jsonb_build_object('source_file_id', $8::text), updated_at = NOW()
     RETURNING *`,
      [
        args.siteId,
        path === "/" ? "index" : path.slice(1).replace(/\//g, "-"),
        path,
        title,
        file.source_run_id,
        phase,
        file.storage_path,
        file.id,
        args.title !== undefined,
      ],
    );
    const page = res.rows[0];
    if (!page) throw new NotFoundError("page", path);
    if (path === "/") {
      await client.query(`UPDATE sites SET root_file_id = $1, updated_at = NOW() WHERE id = $2 AND project_id = $3`, [
        file.id,
        args.siteId,
        args.projectId,
      ]);
    }
    await client.query("COMMIT");
    return page;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export function siteIdFromProjectPath(req: Request): string | null {
  const match = new URL(req.url).pathname.match(/^\/projects\/[a-f0-9-]{36}\/sites\/([a-f0-9-]{36})(?:\/|$)/);
  return match?.[1] ?? null;
}

export function siteDomainIdFromProjectPath(req: Request): string | null {
  const match = new URL(req.url).pathname.match(
    /^\/projects\/[a-f0-9-]{36}\/sites\/[a-f0-9-]{36}\/domains\/([a-f0-9-]{36})(?:\/|$)/,
  );
  return match?.[1] ?? null;
}

export function pageIdFromProjectPath(req: Request): string | null {
  const match = new URL(req.url).pathname.match(
    /^\/projects\/[a-f0-9-]{36}\/sites\/[a-f0-9-]{36}\/pages\/([a-f0-9-]{36})(?:\/|$)/,
  );
  return match?.[1] ?? null;
}

/** Resolves the id only; authorization stays in withProjectAccess (see `projectIdFromFileId`). */
export function siteProjectIdResolver(pool: PgPool) {
  return async (req: Request): Promise<string | null> => {
    const projectMatch = new URL(req.url).pathname.match(
      /^\/projects\/([a-f0-9-]{36})\/sites\/([a-f0-9-]{36})(?:\/|$)/,
    );
    const projectId = projectMatch?.[1];
    const siteId = projectMatch?.[2];
    if (!projectId || !siteId) return null;
    const res = await pool.query<{ project_id: string }>(
      `SELECT s.project_id
         FROM sites s
        WHERE s.id = $1
          AND s.project_id = $2`,
      [siteId, projectId],
    );
    return res.rows[0]?.project_id ?? null;
  };
}

/** How long Verify waits for the `_somic` TXT lookup before telling the user to retry. */
const CUSTOM_DOMAIN_TXT_LOOKUP_TIMEOUT_MS = 5_000;

/** The resolver codes that mean "this record does not exist", as opposed to "DNS did not answer". */
const TXT_RECORD_ABSENT_CODES = new Set(["ENODATA", "ENOTFOUND"]);

/**
 * `found` and `missing` are DNS answers; `unanswered` means the lookup failed or
 * outlived its cap, so the record's presence is unknown and the user should retry.
 */
type CustomDomainTxtProof = "found" | "missing" | "unanswered";

export async function checkCustomDomainTxt(
  hostname: string,
  domainId: string,
  options: { resolveTxt: typeof resolveTxt; timeoutMs?: number },
): Promise<CustomDomainTxtProof> {
  const { txt_name: txtName } = domainDnsInstructions(hostname, domainId);
  const token = domainVerificationToken(domainId);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), options.timeoutMs ?? CUSTOM_DOMAIN_TXT_LOOKUP_TIMEOUT_MS);
  });
  try {
    const answer = await Promise.race([options.resolveTxt(txtName), timedOut]);
    if (answer === "timeout") {
      log.warn("custom domain TXT lookup unanswered", { domainId, code: "timeout" });
      return "unanswered";
    }
    return answer.flat().some((record) => record.trim() === token) ? "found" : "missing";
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
    if (typeof code === "string" && TXT_RECORD_ABSENT_CODES.has(code)) return "missing";
    log.warn("custom domain TXT lookup unanswered", {
      domainId,
      // A non-DNS failure (a TypeError, say) carries no code; its name still tells the cases apart.
      code: typeof code === "string" ? code : error instanceof Error ? error.name : "unknown",
    });
    return "unanswered";
  } finally {
    clearTimeout(timer);
  }
}

export async function listPagesForSite(pool: PgPool, siteId: string): Promise<SitePageRow[]> {
  const res = await pool.query<SitePageRow>(
    `SELECT * FROM site_pages WHERE site_id = $1 AND status <> 'archived' ORDER BY sort_order ASC, path ASC`,
    [siteId],
  );
  return res.rows;
}

export async function listDomainsForSite(pool: PgPool, siteId: string): Promise<SiteDomainRow[]> {
  const res = await pool.query<SiteDomainRow>(
    `SELECT * FROM site_domains WHERE site_id = $1 ORDER BY is_primary DESC, created_at ASC`,
    [siteId],
  );
  return res.rows;
}

/**
 * The answer for any request on a legacy `<slug>.<legacySiteBaseDomain>` Site host,
 * or null for every other host. The server calls it before anything else, so
 * no method or path on that suffix reaches CORS, brokers, proxies or routes.
 * GET/HEAD get 301; other methods get 308 so the method survives the move.
 */
export function legacySiteRedirectResponse(req: Request, url: URL): Response | null {
  const location = legacySiteRedirectUrl(req.headers.get("host"), url);
  if (!location) return null;
  const status = req.method === "GET" || req.method === "HEAD" ? 301 : 308;
  return new Response(null, { status, headers: { Location: location } });
}

/** A published non-HTML asset's cache value; Awesomic-subdomain hosts shorten it at the edge. */
const PUBLISHED_ASSET_IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

function isSitePathLinksAppHost(hostHeader: string | null): boolean {
  const origin = sitePathLinksOrigin();
  if (!origin || !hostHeader) return false;
  const requestHost = normalizeHostHeader(hostHeader);
  return requestHost !== null && requestHost === normalizeHostHeader(new URL(origin).host);
}

export async function handlePublicSite(
  pool: PgPool,
  req: Request,
  storageDriver?: StorageDriver,
): Promise<Response | null> {
  if (req.method !== "GET" && req.method !== "HEAD") return null;
  const url = new URL(req.url);
  // Without the sites wildcard domain, a free link lives at `/s/<slug>/...`
  // on the app host and is served as its subdomain would be, but sandboxed:
  // it shares the app's origin, so it must not run as that origin.
  // Only the app host owns `/s/<slug>`; a custom domain keeps its own `/s/...` paths.
  const pathSite = isSitePathLinksAppHost(req.headers.get("host")) ? parseSitePathRequest(url.pathname) : null;
  if (!pathSite) return servePublicSite(pool, req, url, null, storageDriver);
  const response = pathSite.sitePath
    ? await servePublicSite(pool, req, url, pathSite, storageDriver)
    : new Response(null, { status: 308, headers: { Location: `${pathSite.basePath}/${url.search}` } });
  if (response) applySitePathIsolationHeaders(response.headers);
  return response;
}

async function servePublicSite(
  pool: PgPool,
  req: Request,
  url: URL,
  pathSite: SitePathRequest | null,
  storageDriver?: StorageDriver,
): Promise<Response | null> {
  const requestHostHeader = pathSite ? hostnameFromSiteSlug(pathSite.slug) : req.headers.get("host");
  const siteHost = parsePublicSiteHost(requestHostHeader);
  const platformHost = parseVercelAppHost(requestHostHeader) !== null;
  const host = normalizeHostHeader(requestHostHeader);
  if (!siteHost && !host) return null;
  if (host && isReservedPublicHostname(host) && !siteHost) return null;
  if (!siteHost && host && (host === "localhost" || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host))) return null;
  const basePath = pathSite?.basePath ?? "";
  let publicPath: string;
  let requestHasTrailingSlash: boolean;
  let malformedPath = false;
  try {
    const decodedPath = decodeURIComponent(pathSite?.sitePath ?? url.pathname);
    requestHasTrailingSlash = decodedPath.endsWith("/");
    publicPath = normalizePublicPath(decodedPath);
  } catch {
    malformedPath = true;
    requestHasTrailingSlash = false;
    publicPath = "/";
  }
  // The normalized path never carries a trailing slash, so "/about" and
  // "/about/" share one candidate list; the slash only decides the 308 below.
  const publicPathCandidates = malformedPath
    ? []
    : [publicPath, publicPath === "/" ? "/index.html" : `${publicPath}/index.html`];
  // A page stored as a flat file answers its link: `/about` finally tries
  // `/about.html`. Only a last segment without a dot gets this candidate, so a
  // missing `/a.css` never turns into `/a.css.html`.
  if (isExtensionlessSitePath(publicPath)) {
    publicPathCandidates.push(`${publicPath}.html`);
  }

  const res = await pool.query<{
    storage_path: string | null;
    content_type: string | null;
    size_bytes: number | string | null;
    cache_control: string | null;
    matched_path: string | null;
    domain_kind: "free_subdomain" | "custom";
    site_id: string;
    platform_access: SitePlatformAccess;
    search_indexing: boolean;
    publish_id: string | null;
    site_config: unknown;
  }>(
    `SELECT sd.kind AS domain_kind,
            s.id AS site_id,
            s.platform_access,
            s.search_indexing,
            sp.id AS publish_id,
            sp.site_config,
            published_file.storage_path,
            published_file.content_type,
            published_file.size_bytes,
            published_file.matched_path,
            CASE WHEN lower(published_file.content_type) LIKE 'text/html%' THEN 'no-cache'
                 ELSE '${PUBLISHED_ASSET_IMMUTABLE_CACHE_CONTROL}'
            END AS cache_control
       FROM site_domains sd
       JOIN sites s ON s.id = sd.site_id
       JOIN projects p ON p.id = s.project_id
       LEFT JOIN site_publishes sp
         ON sp.id = s.active_publish_id
        AND sp.status = 'published'
        AND s.status = 'published'
       LEFT JOIN LATERAL (
         SELECT matched.storage_path,
                matched.content_type,
                matched.size_bytes,
                matched.matched_path
           FROM (
             SELECT spp.storage_path,
                    spp.content_type,
                    spp.size_bytes,
                    spp.path AS matched_path,
                    array_position($2::text[], spp.path) AS candidate_position,
                    0 AS source_priority
               FROM site_publish_pages spp
              WHERE spp.publish_id = sp.id
                AND spp.path = ANY($2::text[])
             UNION ALL
             SELECT spa.storage_path,
                    spa.content_type,
                    spa.size_bytes,
                    spa.path AS matched_path,
                    array_position($2::text[], spa.path) AS candidate_position,
                    1 AS source_priority
               FROM site_publish_assets spa
              WHERE spa.publish_id = sp.id
                AND spa.path = ANY($2::text[])
           ) matched
          ORDER BY matched.candidate_position ASC,
                   matched.source_priority ASC
          LIMIT 1
       ) published_file ON TRUE
      WHERE (
            lower(sd.hostname) = lower($1)
         OR (
              sd.kind = 'free_subdomain'
          AND s.slug = $3
          AND lower(sd.hostname) = lower($4)
         )
      )
        AND sd.status = 'active'
        AND (sd.kind = 'custom' OR p.status = 'active')
      ORDER BY (lower(sd.hostname) = lower($1)) DESC,
               sd.is_primary DESC,
               sd.created_at ASC,
               sd.id ASC,
               s.id ASC
      LIMIT 1`,
    [
      host ?? siteHost?.hostname ?? "",
      publicPathCandidates,
      siteHost?.slug ?? "",
      siteHost ? hostnameFromSiteSlug(siteHost.slug) : "",
    ],
  );
  const page = res.rows[0];
  const isPlatformSite = page?.domain_kind === "free_subdomain" || (!page && platformHost);
  if (!page && !siteHost) return null;
  if (!page) {
    return new Response("Not found", {
      status: 404,
      headers: publicSiteHeaders("text/plain; charset=utf-8", "no-cache", undefined, isPlatformSite),
    });
  }
  const isPrivatePlatformSite =
    page.domain_kind === "free_subdomain" && page.platform_access === SITE_PLATFORM_ACCESS_PROJECT;
  if (page.domain_kind === "free_subdomain") {
    const accessResponse = enforcePlatformSiteAccess(req, {
      siteId: page.site_id,
      host: pathSite ? (normalizeHostHeader(req.headers.get("host")) ?? "") : (host ?? siteHost?.hostname ?? ""),
      platformAccess: page.platform_access,
      ...(pathSite ? { pathSite } : {}),
    });
    if (accessResponse) return accessResponse;
  }
  // platformSiteHeaders starts every Awesomic-address response as noindex; the
  // site's own indexing decision then replaces it on everything served below.
  const robots = siteRobotsHeaderValue({
    domainKind: page.domain_kind,
    searchIndexing: page.search_indexing,
    platformAccess: page.platform_access,
  });
  const siteHeaders = (headers: Headers): Headers => {
    applySiteRobotsHeader(headers, robots);
    return isPrivatePlatformSite ? privateSiteHeaders(headers) : headers;
  };
  const siteConfig = readStoredSiteConfig(page.site_config, page.publish_id);
  if (!page.storage_path || !page.content_type || page.size_bytes == null) {
    // The site's own somic.site.json may name an SPA fallback or a 404 page for a missing path.
    const fallback =
      page.publish_id && siteConfig
        ? await findSiteFallbackFile(pool, page.publish_id, siteConfig, malformedPath ? null : publicPath)
        : null;
    if (fallback) {
      const body =
        req.method === "HEAD" ? null : await (storageDriver ?? getStorageDriver()).getStream(fallback.storage_path);
      return new Response(body, {
        status: fallback.status,
        headers: siteHeaders(
          publicSiteHeaders(fallback.content_type, "no-cache", String(fallback.size_bytes), isPlatformSite),
        ),
      });
    }
    return new Response("Not found", {
      status: 404,
      headers: siteHeaders(publicSiteHeaders("text/plain; charset=utf-8", "no-cache", undefined, isPlatformSite)),
    });
  }
  // `folder_index: "serve"` answers `/about` with `about/index.html` itself; by default the
  // slashless address redirects so the page's relative links resolve inside its folder.
  if (
    !requestHasTrailingSlash &&
    page.matched_path === publicPathCandidates[1] &&
    siteConfig?.folder_index !== "serve"
  ) {
    // Location must come from the normalized path, never raw url.pathname: a
    // request like `//evil.example` keeps its double slash in pathname and
    // would echo back a scheme-relative (open) redirect.
    return new Response(null, {
      status: 308,
      headers: siteHeaders(platformSiteHeaders(isPlatformSite, { Location: `${basePath}${publicPath}/${url.search}` })),
    });
  }

  const storage = storageDriver ?? getStorageDriver();
  const size = Number(page.size_bytes);
  const rangeHeader = req.headers.get("Range");
  if (req.method === "GET" && rangeHeader) {
    const range = parseByteRange(rangeHeader, size);
    if (!range) {
      // `page.size_bytes` is the only one of these entity lengths that reaches
      // the parser unvalidated, so advertise it back only when it is a real
      // length — never as `bytes */NaN`.
      return Number.isSafeInteger(size) && size >= 0
        ? new Response(null, {
            status: 416,
            headers: siteHeaders(platformSiteHeaders(isPlatformSite, { "Content-Range": `bytes */${size}` })),
          })
        : new Response(null, { status: 416, headers: siteHeaders(platformSiteHeaders(isPlatformSite)) });
    }
    const { start, end } = range;
    const rangeStream = await storage.getStream(page.storage_path, { start, end });
    const headers = siteHeaders(
      publicSiteHeaders(page.content_type, page.cache_control ?? "no-cache", String(end - start + 1), isPlatformSite),
    );
    headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
    return new Response(rangeStream, {
      status: 206,
      headers,
    });
  }

  const stream = await storage.getStream(page.storage_path);
  if (req.method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: siteHeaders(
        publicSiteHeaders(page.content_type, page.cache_control ?? "no-cache", String(page.size_bytes), isPlatformSite),
      ),
    });
  }
  return new Response(stream, {
    status: 200,
    headers: siteHeaders(
      publicSiteHeaders(page.content_type, page.cache_control ?? "no-cache", String(page.size_bytes), isPlatformSite),
    ),
  });
}

function publicSiteHeaders(
  contentType: string,
  cacheControl: string,
  contentLength?: string,
  platformSite = false,
): Headers {
  const headers = platformSiteHeaders(platformSite, {
    "Content-Type": contentType,
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    // Published user HTML lives on its own sites-base-domain origin and is
    // never embedded by the app (app iframes target same-origin /api/artifacts).
    // Refuse framing so an Awesomic Studio-branded subdomain can't be wrapped for
    // clickjacking. frame-ancestors only — NOT a content CSP — so the site's
    // own scripts/styles still load. DENY covers legacy browsers.
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "frame-ancestors 'none'",
    "Accept-Ranges": "bytes",
  });
  if (contentLength) headers.set("Content-Length", contentLength);
  return headers;
}

/**
 * Awesomic-address baseline: short edge cache and a fail-closed noindex. Once
 * the site is known, handlePublicSite's `siteHeaders` replaces the robots value
 * with the site's own decision (siteRobotsHeaderValue).
 */
function platformSiteHeaders(platformSite: boolean, initial?: HeadersInit): Headers {
  const headers = new Headers(initial);
  if (platformSite) {
    const cacheControl = headers.get("Cache-Control");
    if (!cacheControl) headers.set("Cache-Control", "no-cache");
    else if (cacheControl === PUBLISHED_ASSET_IMMUTABLE_CACHE_CONTROL) {
      headers.set("Cache-Control", SITE_PLATFORM_CACHE_CONTROL);
    }
    headers.set("X-Robots-Tag", PLATFORM_SITE_ROBOTS_HEADER_VALUE);
  }
  return headers;
}
