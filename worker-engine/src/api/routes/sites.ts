import { randomUUID } from "node:crypto";
import { resolveTxt } from "node:dns/promises";
import { basename } from "node:path";
import {
  listStorageBackedPublishAssetsForSources,
  materializeConfiguredSitePublishPages,
} from "@/api/lib/site-auto-publish.ts";
import { hostnameFromSiteSlug, validateCustomHostname } from "@/api/lib/site-domain-helpers.ts";
import {
  insertProjectFreeSubdomainIfMissing,
  lockProjectFreeSubdomain,
  renameProjectFreeSubdomain,
} from "@/api/lib/site-project-subdomain.ts";
import {
  archiveSitePagesOutsidePublish,
  loadLiveSitePublishFiles,
  materializeSitePublishAssets,
  pageSlugFromPublicPath,
  publicPathForPageSlug,
} from "@/api/lib/site-publish-pages.ts";
import { distinctSitePublishPageRows, sitePublishPageRowPath } from "@/api/lib/site-publish-path.ts";
import {
  listSitePublishRootFiles,
  materializeSelectedSitePublishRoot,
  mergeConfiguredSitePages,
} from "@/api/lib/site-publish-root.ts";
import {
  resolveSitePublishHomepageSource,
  resolveSitePublishSourceFiles,
  type SitePublishSourceFileRow,
} from "@/api/lib/site-publish-source-files.ts";
import { validateSiteSlug } from "@/api/lib/site-slug-helpers.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import {
  createProjectAccessMiddleware,
  markResourceTeamResolver,
  projectIdFromPath,
} from "@/api/middleware/project-access.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import { refuseCanary } from "@/auth/canary.ts";
import type { PgPool } from "@/db/pool.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import { getStorageDriver } from "@/storage/index.ts";
import {
  resolveSiteAccessHandshake,
  SITE_ACCESS_RETURN_QUERY_KEY,
  SITE_ACCESS_SITE_QUERY_KEY,
  SITE_PLATFORM_ACCESS_VALUES,
  type SitePlatformAccess,
  siteAccessAppOrigin,
} from "./site-platform-access.ts";
import { createCustomDomainLifecycle } from "./sites-custom-domains.ts";
import {
  assertProjectFile,
  handlePublicSite,
  listDomainsForSite,
  listPagesForSite,
  loadSiteForProject,
  lockSiteMutationBoundary,
  nextAvailableSlug,
  normalizePublicPath,
  pageIdFromProjectPath,
  type SiteDomainRow,
  type SitePageRow,
  type SitePublishRow,
  type SiteRow,
  type SitesRouteOptions,
  serializeDomain,
  serializePage,
  serializePublish,
  serializeSite,
  siteDomainIdFromProjectPath,
  siteIdFromProjectPath,
  siteProjectIdResolver,
  toJsonObject,
  validateDescription,
  validateHomepagePath,
  validateName,
  validateOptionalUuid,
  validateUuid,
} from "./sites-helpers.ts";

export { isStudioHost } from "./sites-helpers.ts";

export function createSitesRoutes(pool: PgPool, options: SitesRouteOptions = {}) {
  const dns = { resolveTxt: options.resolveTxt ?? resolveTxt };
  const customDomains = createCustomDomainLifecycle({
    pool,
    customHostnames: options.customHostnames ?? null,
    dns,
  });
  const { withProjectAccess } = createProjectAccessMiddleware(pool);
  const projectSitesPattern = /^\/projects\/([a-f0-9-]{36})\/sites(?:\/|$)/;

  const withProjectView = withProjectAccess(projectIdFromPath(projectSitesPattern), "view");
  const withProjectEdit = withProjectAccess(projectIdFromPath(projectSitesPattern), "edit");
  const withSiteView = withProjectAccess(siteProjectIdResolver(pool), "view");
  const withSiteEdit = withProjectAccess(siteProjectIdResolver(pool), "edit");

  async function accessPlatformSite(req: Request, ctx: AuthContext): Promise<Response> {
    const requestUrl = new URL(req.url);
    return resolveSiteAccessHandshake(pool, {
      siteId: requestUrl.searchParams.get(SITE_ACCESS_SITE_QUERY_KEY),
      returnPath: requestUrl.searchParams.get(SITE_ACCESS_RETURN_QUERY_KEY),
      ctx,
      appOrigin: siteAccessAppOrigin(),
    });
  }

  async function listSites(req: Request, ctx: AuthContext): Promise<Response> {
    return withProjectView(async (_req, projectCtx) => {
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
          WHERE s.project_id = $1
            AND s.status <> 'archived'
          ORDER BY s.updated_at DESC`,
        [projectCtx.projectId],
      );
      return jsonResponse({ sites: res.rows.map((site) => serializeSite(site, projectCtx.projectRole)) });
    })(req, ctx);
  }

  async function createSite(req: Request, ctx: AuthContext): Promise<Response> {
    return withProjectEdit(async (request, projectCtx) => {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const name = validateName(body.name);
      const rootFileId = validateUuid(body.root_file_id, "root_file_id");
      const description = validateDescription(body.description);
      const slug = await nextAvailableSlug(pool, typeof body.slug === "string" ? body.slug : name);
      const hostname = hostnameFromSiteSlug(slug);

      const sourceFile = await assertProjectFile(pool, projectCtx.projectId, rootFileId);
      const sourceMetadata = toJsonObject(sourceFile.metadata);
      const sourcePhase = typeof sourceMetadata.artifactPhase === "string" ? sourceMetadata.artifactPhase : null;

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await lockProjectFreeSubdomain(client, projectCtx.projectId);
        const siteId = randomUUID();
        const siteRes = await client.query<SiteRow>(
          `INSERT INTO sites (id, project_id, root_file_id, name, slug, description, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING *,
             NULL::text AS default_hostname,
             NULL::text AS primary_domain,
             0::int AS page_count,
             0::int AS domain_count,
             NULL::text AS last_attempt_status,
             NULL::text AS last_attempt_error,
             NULL::timestamptz AS last_published_at`,
          [siteId, projectCtx.projectId, rootFileId, name, slug, description, projectCtx.userId],
        );
        const freeDomain = await insertProjectFreeSubdomainIfMissing(client, {
          projectId: projectCtx.projectId,
          siteId,
          hostname,
        });
        await client.query(
          `INSERT INTO site_pages (site_id, slug, path, title, source_run_id, source_phase, html_storage_path, sort_order)
           VALUES ($1, 'index', '/', 'Home', $2, $3, $4, 0)
           ON CONFLICT (site_id, path) DO NOTHING`,
          [siteId, sourceFile.source_run_id, sourcePhase, sourceFile.storage_path],
        );
        await client.query("COMMIT");
        const insertedSite = siteRes.rows[0];
        if (!insertedSite) throw new NotFoundError("site", siteId);
        const site = {
          ...insertedSite,
          default_hostname: freeDomain?.hostname ?? null,
          primary_domain: freeDomain?.hostname ?? null,
          page_count: 1,
          domain_count: freeDomain ? 1 : 0,
          last_published_at: null,
        };
        return jsonResponse({ site: serializeSite(site, projectCtx.projectRole) }, 201);
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    })(req, ctx);
  }

  async function getSite(req: Request, ctx: AuthContext): Promise<Response> {
    return withSiteView(async (request, projectCtx) => {
      const siteId = siteIdFromProjectPath(request);
      if (!siteId) throw new NotFoundError("site", "not_found");
      const site = await loadSiteForProject(pool, projectCtx.projectId, siteId);
      if (!site) throw new NotFoundError("site", siteId);
      const pages = await listPagesForSite(pool, siteId);
      return jsonResponse({ site: serializeSite(site, projectCtx.projectRole), pages: pages.map(serializePage) });
    })(req, ctx);
  }

  async function updateSite(req: Request, ctx: AuthContext): Promise<Response> {
    return withSiteEdit(async (request, projectCtx) => {
      const siteId = siteIdFromProjectPath(request);
      if (!siteId) throw new NotFoundError("site", "not_found");
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const updates: string[] = [];
      const params: unknown[] = [siteId, projectCtx.projectId];

      if ("name" in body) {
        params.push(validateName(body.name));
        updates.push(`name = $${params.length}`);
      }
      if ("description" in body) {
        params.push(validateDescription(body.description));
        updates.push(`description = $${params.length}`);
      }
      if ("homepage_path" in body) {
        params.push(validateHomepagePath(body.homepage_path));
        updates.push(`homepage_path = $${params.length}`);
      }
      if ("search_indexing" in body) {
        if (typeof body.search_indexing !== "boolean") throw new ValidationError("search_indexing must be a boolean");
        params.push(body.search_indexing);
        updates.push(`search_indexing = $${params.length}`);
      }
      if ("platform_access" in body) {
        if (!SITE_PLATFORM_ACCESS_VALUES.includes(body.platform_access as SitePlatformAccess)) {
          throw new ValidationError("platform_access must be project or public");
        }
        params.push(body.platform_access);
        updates.push(`platform_access = $${params.length}`);
      }
      if (updates.length === 0) throw new ValidationError("no supported fields to update");

      const res = await pool.query<SiteRow>(
        `UPDATE sites
            SET ${updates.join(", ")},
                updated_at = NOW()
          WHERE id = $1 AND project_id = $2
          RETURNING *,
            (SELECT hostname FROM site_domains WHERE site_id = sites.id AND kind = 'free_subdomain' AND is_primary = TRUE LIMIT 1)
            AS default_hostname,
            (SELECT hostname FROM site_domains WHERE site_id = sites.id AND is_primary = TRUE AND status = 'active' LIMIT 1)
            AS primary_domain,
            (SELECT COUNT(*)::int FROM site_pages WHERE site_id = sites.id AND status <> 'archived') AS page_count,
            (SELECT COUNT(*)::int FROM site_domains WHERE site_id = sites.id AND status <> 'disabled') AS domain_count,
            (SELECT sp.status FROM site_publishes sp WHERE sp.site_id = sites.id ORDER BY sp.created_at DESC LIMIT 1)
            AS last_attempt_status,
            (SELECT sp.error FROM site_publishes sp WHERE sp.site_id = sites.id ORDER BY sp.created_at DESC LIMIT 1)
            AS last_attempt_error,
            (SELECT published_at FROM site_publishes WHERE id = sites.active_publish_id) AS last_published_at`,
        params,
      );
      const site = res.rows[0];
      if (!site) throw new NotFoundError("site", siteId);
      return jsonResponse({ site: serializeSite(site, projectCtx.projectRole) });
    })(req, ctx);
  }

  async function listDomains(req: Request, ctx: AuthContext): Promise<Response> {
    return withSiteView(async (request) => {
      const siteId = siteIdFromProjectPath(request);
      if (!siteId) throw new NotFoundError("site", "not_found");
      const res = await pool.query<SiteDomainRow>(
        `SELECT * FROM site_domains WHERE site_id = $1 ORDER BY is_primary DESC, created_at ASC`,
        [siteId],
      );
      return jsonResponse({ domains: res.rows.map(serializeDomain) });
    })(req, ctx);
  }

  async function updateFreeSubdomain(req: Request, ctx: AuthContext): Promise<Response> {
    return withSiteEdit(async (request, projectCtx) => {
      const siteId = siteIdFromProjectPath(request);
      if (!siteId) throw new NotFoundError("site", "not_found");
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      if (typeof body.slug !== "string") throw new ValidationError("slug must be a string");
      const slug = validateSiteSlug(body.slug);
      const site = await loadSiteForProject(pool, projectCtx.projectId, siteId);
      if (!site) throw new NotFoundError("site", siteId);
      await renameProjectFreeSubdomain(pool, { projectId: projectCtx.projectId, siteId, slug });

      const updatedSite = await loadSiteForProject(pool, projectCtx.projectId, siteId);
      if (!updatedSite) throw new NotFoundError("site", siteId);
      const domains = await listDomainsForSite(pool, siteId);
      return jsonResponse({
        site: serializeSite(updatedSite, projectCtx.projectRole),
        domains: domains.map(serializeDomain),
      });
    })(req, ctx);
  }

  async function addCustomDomain(req: Request, ctx: AuthContext): Promise<Response> {
    refuseCanary(ctx, "custom_domain");
    return withSiteEdit(async (request, projectCtx) => {
      const siteId = siteIdFromProjectPath(request);
      if (!siteId) throw new NotFoundError("site", "not_found");
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const hostname = validateCustomHostname(body.hostname);
      // Refuse up front on a server that could never connect it; Cloudflare itself
      // is only asked once Verify has the TXT ownership proof, so adding a name
      // costs nothing on the zone.
      customDomains.requireCustomHostnames();
      const site = await loadSiteForProject(pool, projectCtx.projectId, siteId);
      if (!site) throw new NotFoundError("site", siteId);

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await lockSiteMutationBoundary(client, projectCtx.projectId, siteId);
        const existing = await client.query(`SELECT 1 FROM site_domains WHERE lower(hostname) = lower($1) LIMIT 1`, [
          hostname,
        ]);
        if (existing.rows.length > 0) throw new ValidationError("domain is already connected to a site");
        const res = await client.query<SiteDomainRow>(
          `INSERT INTO site_domains (site_id, hostname, kind, status, is_primary)
           VALUES ($1, $2, 'custom', 'pending', FALSE)
           RETURNING *`,
          [siteId, hostname],
        );
        const domain = res.rows[0];
        if (!domain) throw new NotFoundError("domain", hostname);
        await client.query("COMMIT");
        return jsonResponse({ domain: serializeDomain(domain) }, 201);
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })(req, ctx);
  }

  async function verifyCustomDomain(req: Request, ctx: AuthContext): Promise<Response> {
    refuseCanary(ctx, "custom_domain");
    return withSiteEdit(async (request, projectCtx) => {
      const siteId = siteIdFromProjectPath(request);
      const domainId = siteDomainIdFromProjectPath(request);
      if (!siteId || !domainId) throw new NotFoundError("domain", "not_found");
      const domainRes = await pool.query<SiteDomainRow>(`SELECT * FROM site_domains WHERE id = $1 AND site_id = $2`, [
        domainId,
        siteId,
      ]);
      const domain = domainRes.rows[0];
      if (!domain) throw new NotFoundError("domain", domainId);
      if (domain.kind !== "custom") throw new ValidationError("free subdomains do not need DNS verification");
      const row = await customDomains.activate({ projectId: projectCtx.projectId, siteId, domain });
      return jsonResponse({ domain: serializeDomain(row) });
    })(req, ctx);
  }

  async function setPrimaryDomain(req: Request, ctx: AuthContext): Promise<Response> {
    return withSiteEdit(async (request, projectCtx) => {
      const siteId = siteIdFromProjectPath(request);
      const domainId = siteDomainIdFromProjectPath(request);
      if (!siteId || !domainId) throw new NotFoundError("domain", "not_found");
      const domainRes = await pool.query<SiteDomainRow>(`SELECT * FROM site_domains WHERE id = $1 AND site_id = $2`, [
        domainId,
        siteId,
      ]);
      const domain = domainRes.rows[0];
      if (!domain) throw new NotFoundError("domain", domainId);
      if (domain.status !== "active") throw new ValidationError("only active domains can be primary");

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await lockSiteMutationBoundary(client, projectCtx.projectId, siteId);
        await client.query(`UPDATE site_domains SET is_primary = FALSE WHERE site_id = $1`, [siteId]);
        await client.query(
          `UPDATE site_domains
              SET is_primary = TRUE,
                  updated_at = NOW()
            WHERE id = $1 AND site_id = $2`,
          [domainId, siteId],
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }

      const domains = await listDomainsForSite(pool, siteId);
      return jsonResponse({ domains: domains.map(serializeDomain) });
    })(req, ctx);
  }

  async function deleteCustomDomain(req: Request, ctx: AuthContext): Promise<Response> {
    return withSiteEdit(async (request, projectCtx) => {
      const siteId = siteIdFromProjectPath(request);
      const domainId = siteDomainIdFromProjectPath(request);
      if (!siteId || !domainId) throw new NotFoundError("domain", "not_found");
      const domainRes = await pool.query<SiteDomainRow>(`SELECT * FROM site_domains WHERE id = $1 AND site_id = $2`, [
        domainId,
        siteId,
      ]);
      const domain = domainRes.rows[0];
      if (!domain) throw new NotFoundError("domain", domainId);
      if (domain.kind === "free_subdomain") throw new ValidationError("free Awesomic subdomain cannot be removed");
      await customDomains.remove({ projectId: projectCtx.projectId, siteId, domain });

      const domains = await listDomainsForSite(pool, siteId);
      return jsonResponse({ domains: domains.map(serializeDomain) });
    })(req, ctx);
  }

  async function listPages(req: Request, ctx: AuthContext): Promise<Response> {
    return withSiteView(async (request) => {
      const siteId = siteIdFromProjectPath(request);
      if (!siteId) throw new NotFoundError("site", "not_found");
      const pages = await listPagesForSite(pool, siteId);
      return jsonResponse({ pages: pages.map(serializePage) });
    })(req, ctx);
  }

  async function createPage(req: Request, ctx: AuthContext): Promise<Response> {
    return withSiteEdit(async (request, projectCtx) => {
      const siteId = siteIdFromProjectPath(request);
      if (!siteId) throw new NotFoundError("site", "not_found");
      const body = await readJsonBody<Record<string, unknown>>(request);
      const fileId = validateUuid(body.file_id, "file_id");
      const site = await loadSiteForProject(pool, projectCtx.projectId, siteId);
      if (!site) throw new NotFoundError("site", siteId);
      const file = await assertProjectFile(pool, projectCtx.projectId, fileId);
      if (!file.storage_path) throw new ValidationError("source artifact has no storage path");

      const path = validateNewPagePath(body.path, file.name);
      const slug = pageSlugFromPublicPath(path);
      const title = validateNewPageTitle(body.title, file.name);
      const sourceMetadata = toJsonObject(file.metadata);
      const sourcePhase = typeof sourceMetadata.artifactPhase === "string" ? sourceMetadata.artifactPhase : null;

      const res = await pool.query<SitePageRow>(
        `INSERT INTO site_pages (
           site_id, slug, path, title, source_run_id, source_phase, html_storage_path, status, sort_order, metadata
         )
         VALUES (
           $1, $2, $3, $4, $5, $6, $7, 'ready',
           COALESCE((SELECT MAX(sort_order) + 1 FROM site_pages WHERE site_id = $1), 0),
           jsonb_build_object('source_file_id', $8::text)
         )
         ON CONFLICT (site_id, path) DO UPDATE
           SET slug = EXCLUDED.slug,
               title = EXCLUDED.title,
               source_run_id = EXCLUDED.source_run_id,
               source_phase = EXCLUDED.source_phase,
               html_storage_path = EXCLUDED.html_storage_path,
               status = 'ready',
               metadata = coalesce(site_pages.metadata, '{}'::jsonb) || jsonb_build_object('source_file_id', $8::text),
               updated_at = NOW()
         RETURNING *`,
        [siteId, slug, path, title, file.source_run_id, sourcePhase, file.storage_path, file.id],
      );
      const page = res.rows[0];
      if (!page) throw new NotFoundError("page", path);
      if (page.path === "/") {
        await pool.query(`UPDATE sites SET root_file_id = $1, updated_at = NOW() WHERE id = $2 AND project_id = $3`, [
          file.id,
          siteId,
          projectCtx.projectId,
        ]);
      } else {
        await pool.query(`UPDATE sites SET updated_at = NOW() WHERE id = $1 AND project_id = $2`, [
          siteId,
          projectCtx.projectId,
        ]);
      }
      return jsonResponse({ page: serializePage(page) }, 201);
    })(req, ctx);
  }

  async function updatePageSource(req: Request, ctx: AuthContext): Promise<Response> {
    return withSiteEdit(async (request, projectCtx) => {
      const siteId = siteIdFromProjectPath(request);
      const pageId = pageIdFromProjectPath(request);
      if (!siteId || !pageId) throw new NotFoundError("page", "not_found");
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const fileId = validateUuid(body.file_id, "file_id");
      const site = await loadSiteForProject(pool, projectCtx.projectId, siteId);
      if (!site) throw new NotFoundError("site", siteId);
      const file = await assertProjectFile(pool, projectCtx.projectId, fileId);
      if (!file.storage_path) throw new ValidationError("source artifact has no storage path");
      const sourcePhase =
        typeof toJsonObject(file.metadata).artifactPhase === "string"
          ? (toJsonObject(file.metadata).artifactPhase as string)
          : null;

      const res = await pool.query<SitePageRow>(
        `UPDATE site_pages
            SET source_run_id = $4,
                source_phase = $5,
                html_storage_path = $6,
                status = 'ready',
                metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('source_file_id', $7::text),
                updated_at = NOW()
          WHERE id = $1
            AND site_id = $2
            AND EXISTS (SELECT 1 FROM sites WHERE id = $2 AND project_id = $3)
          RETURNING *`,
        [pageId, siteId, projectCtx.projectId, file.source_run_id, sourcePhase, file.storage_path, file.id],
      );
      const page = res.rows[0];
      if (!page) throw new NotFoundError("page", pageId);
      if (page.path === "/") {
        await pool.query(`UPDATE sites SET root_file_id = $1, updated_at = NOW() WHERE id = $2 AND project_id = $3`, [
          file.id,
          siteId,
          projectCtx.projectId,
        ]);
      }
      return jsonResponse({ page: serializePage(page) });
    })(req, ctx);
  }

  async function listPublishes(req: Request, ctx: AuthContext): Promise<Response> {
    return withSiteView(async (request) => {
      const siteId = siteIdFromProjectPath(request);
      if (!siteId) throw new NotFoundError("site", "not_found");
      const res = await pool.query<SitePublishRow>(
        `SELECT * FROM site_publishes WHERE site_id = $1 ORDER BY created_at DESC LIMIT 50`,
        [siteId],
      );
      return jsonResponse({ publishes: res.rows.map(serializePublish) });
    })(req, ctx);
  }

  async function publishSite(req: Request, ctx: AuthContext): Promise<Response> {
    refuseCanary(ctx, "publish_site");
    return withSiteEdit(async (request, projectCtx) => {
      const siteId = siteIdFromProjectPath(request);
      if (!siteId) throw new NotFoundError("site", "not_found");
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const sourceFileId = validateOptionalUuid(body.source_artifact_file_id, "source_artifact_file_id");
      const site = await loadSiteForProject(pool, projectCtx.projectId, siteId);
      if (!site) throw new NotFoundError("site", siteId);
      const expectedActivePublishId = site.active_publish_id;
      const selectedPublishRoot = site.publish_root
        ? await listSitePublishRootFiles(pool, projectCtx.projectId, site.publish_root)
        : null;
      const sitePages = await listPagesForSite(pool, siteId);
      const homepageResolution =
        sourceFileId || selectedPublishRoot
          ? null
          : await resolveSitePublishHomepageSource(pool, projectCtx.projectId, {
              rootFileId: site.root_file_id,
              homepagePath: site.homepage_path || "/",
              pages: sitePages,
            });
      const requestedSourceFileId = sourceFileId ?? homepageResolution?.requestedFileId ?? null;
      const file =
        selectedPublishRoot?.homepage ??
        homepageResolution?.file ??
        (requestedSourceFileId
          ? (await resolveSitePublishSourceFiles(pool, projectCtx.projectId, [requestedSourceFileId])).get(
              requestedSourceFileId,
            )
          : null);
      if (!file) throw new ValidationError("source_artifact_file_id is required for first publish");
      if (!file.storage_path) throw new ValidationError("source artifact has no storage path");

      const publishId = randomUUID();
      const storagePrefix = `teams/${projectCtx.projectTeamId}/projects/${projectCtx.projectId}/sites/${siteId}/publishes/${publishId}`;
      const storage = options.storage ?? getStorageDriver();

      const publishRes = await pool.query<SitePublishRow>(
        `INSERT INTO site_publishes (
           id, site_id, source_kind, source_run_id, source_artifact_file_id, source_phase,
           status, storage_prefix, created_by
         )
         VALUES ($1, $2, 'project_file', $3, $4, $5, 'publishing', $6, $7)
         RETURNING *`,
        [
          publishId,
          siteId,
          file.source_run_id,
          file.id,
          typeof toJsonObject(file.metadata).artifactPhase === "string"
            ? (toJsonObject(file.metadata).artifactPhase as string)
            : null,
          storagePrefix,
          projectCtx.userId,
        ],
      );

      try {
        const publishContext = {
          teamId: projectCtx.projectTeamId,
          projectId: projectCtx.projectId,
          siteId,
          publishId,
          homepagePath: site.homepage_path || "/",
          liveFiles: await loadLiveSitePublishFiles(pool, expectedActivePublishId),
        };
        const materializedRoot =
          selectedPublishRoot && site.publish_root
            ? await materializeSelectedSitePublishRoot({
                selected: selectedPublishRoot,
                publishRoot: site.publish_root,
                storage,
                context: publishContext,
              })
            : null;
        const configuredPageMaterialization = await materializeConfiguredSitePublishPages({
          pool,
          projectId: projectCtx.projectId,
          storage,
          sourceFile: file,
          configuredPages: sitePages,
          context: publishContext,
          skipUnavailableSources: materializedRoot !== null,
          fallbackToSourceWhenEmpty: materializedRoot === null,
        });
        const configuredPageSourceByRequestedId = configuredPageMaterialization.sourceByRequestedId;
        const assetSourceById = new Map([[file.id, file]]);
        for (const [requestedId, assetSource] of configuredPageSourceByRequestedId) {
          assetSourceById.set(requestedId, assetSource);
        }
        const assetSources = [
          { ...file, publicPagePath: site.homepage_path || "/" },
          ...sitePages.flatMap((page) => {
            const sourceFileId = toJsonObject(page.metadata).source_file_id;
            const assetSource = typeof sourceFileId === "string" ? assetSourceById.get(sourceFileId) : null;
            return assetSource ? [{ ...assetSource, publicPagePath: page.path }] : [];
          }),
        ];
        const publishPages = distinctSitePublishPageRows(
          materializedRoot
            ? mergeConfiguredSitePages(materializedRoot.pages, configuredPageMaterialization.pages)
            : configuredPageMaterialization.pages,
        );
        const publishAssets =
          materializedRoot?.assets ??
          (await materializeSitePublishAssets({
            storage,
            sourceFile: file,
            pages: publishPages,
            configuredAssets: await listStorageBackedPublishAssetsForSources(
              pool,
              projectCtx.projectId,
              assetSources,
              storage,
              homepageResolution?.mode === "configured_snapshot"
                ? {
                    prevalidatedSourceById: new Map([[file.id, file as SitePublishSourceFileRow]]),
                  }
                : {},
            ),
            context: publishContext,
          }));

        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const previous = await client.query<{ active_publish_id: string | null }>(
            `SELECT active_publish_id FROM sites WHERE id = $1 AND project_id = $2 FOR UPDATE`,
            [siteId, projectCtx.projectId],
          );
          const previousId = previous.rows[0]?.active_publish_id;
          if (previousId !== expectedActivePublishId) {
            await client.query(
              `UPDATE site_publishes
                  SET status = 'superseded',
                      error = 'publish superseded by newer publish'
                WHERE id = $1`,
              [publishId],
            );
          } else {
            for (const [index, page] of publishPages.entries()) {
              await client.query(
                `INSERT INTO site_publish_pages (
                   publish_id, slug, path, storage_path, content_type, size_bytes, checksum_sha256
                 )
                 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                [
                  publishId,
                  page.slug,
                  sitePublishPageRowPath(page),
                  page.storagePath,
                  page.contentType,
                  page.sizeBytes,
                  page.checksumSha256,
                ],
              );
              await client.query(
                `INSERT INTO site_pages (
                   site_id, slug, path, title, source_run_id, source_phase, html_storage_path, status, sort_order
                 )
                 VALUES ($1, $2, $3, $4, $5, $6, $7, 'ready', $8)
                 ON CONFLICT (site_id, path) DO UPDATE
                   SET slug = EXCLUDED.slug,
                       title = EXCLUDED.title,
                       source_run_id = EXCLUDED.source_run_id,
                       source_phase = EXCLUDED.source_phase,
                       html_storage_path = EXCLUDED.html_storage_path,
                       status = 'ready',
                       sort_order = EXCLUDED.sort_order,
                       updated_at = NOW()`,
                [
                  siteId,
                  page.slug,
                  page.path,
                  page.title,
                  page.sourceRunId,
                  page.sourcePhase,
                  page.sourceStoragePath,
                  index,
                ],
              );
            }
            for (const asset of publishAssets) {
              await client.query(
                `INSERT INTO site_publish_assets (
                   publish_id, path, storage_path, content_type, size_bytes, checksum_sha256
                 )
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [publishId, asset.path, asset.storagePath, asset.contentType, asset.sizeBytes, asset.checksumSha256],
              );
            }
            await archiveSitePagesOutsidePublish(client, {
              siteId,
              projectId: projectCtx.projectId,
              publishId,
              publishedPaths: publishPages.map((page) => page.path),
            });
            if (previousId) {
              await client.query(`UPDATE site_publishes SET status = 'superseded' WHERE id = $1`, [previousId]);
            }
            await client.query(
              `UPDATE site_publishes SET status = 'published', published_at = NOW(), site_config = $2 WHERE id = $1`,
              [publishId, materializedRoot?.siteConfig ?? null],
            );
            await client.query(
              `UPDATE sites
                  SET active_publish_id = $1,
                      status = 'published',
                      root_file_id = COALESCE(root_file_id, $2),
                      updated_at = NOW()
                WHERE id = $3 AND project_id = $4`,
              [publishId, file.id, siteId, projectCtx.projectId],
            );
            await client.query(
              `INSERT INTO site_publish_jobs (publish_id, status, attempts)
               VALUES ($1, 'completed', 1)`,
              [publishId],
            );
          }
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK").catch(() => undefined);
          throw err;
        } finally {
          client.release();
        }
      } catch (err) {
        await pool.query(`UPDATE site_publishes SET status = 'failed', error = $2 WHERE id = $1`, [
          publishId,
          err instanceof Error ? err.message : String(err),
        ]);
        await pool.query(
          `UPDATE sites
              SET status = CASE WHEN active_publish_id IS NULL THEN 'publish_failed' ELSE status END
            WHERE id = $1`,
          [siteId],
        );
        throw err;
      }

      const published = await pool.query<SitePublishRow>(`SELECT * FROM site_publishes WHERE id = $1`, [publishId]);
      const updatedSite = await loadSiteForProject(pool, projectCtx.projectId, siteId);
      if (!updatedSite) throw new NotFoundError("site", siteId);
      const publish = published.rows[0] ?? publishRes.rows[0];
      if (!publish) throw new NotFoundError("publish", publishId);
      const serializedSite = serializeSite(updatedSite, projectCtx.projectRole);
      return jsonResponse(
        {
          publish: serializePublish(publish),
          site: serializedSite,
          published_url: serializedSite.published_url,
        },
        201,
      );
    })(req, ctx);
  }

  async function rollbackPublish(req: Request, ctx: AuthContext): Promise<Response> {
    refuseCanary(ctx, "publish_site");
    return withSiteEdit(async (request, projectCtx) => {
      const path = new URL(request.url).pathname;
      const match = path.match(
        /^\/projects\/[a-f0-9-]{36}\/sites\/([a-f0-9-]{36})\/publishes\/([a-f0-9-]{36})\/rollback$/,
      );
      const siteId = match?.[1];
      const publishId = match?.[2];
      if (!siteId || !publishId) throw new NotFoundError("publish", "not_found");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const publishRes = await client.query<SitePublishRow>(
          `SELECT *
             FROM site_publishes
            WHERE id = $1
              AND site_id = $2
              AND status IN ('published', 'superseded')
            FOR UPDATE`,
          [publishId, siteId],
        );
        const publish = publishRes.rows[0];
        if (!publish) throw new NotFoundError("publish", publishId);
        const previous = await client.query<{ active_publish_id: string | null }>(
          `SELECT active_publish_id FROM sites WHERE id = $1 AND project_id = $2 FOR UPDATE`,
          [siteId, projectCtx.projectId],
        );
        const previousId = previous.rows[0]?.active_publish_id;
        if (!previousId) throw new NotFoundError("site", siteId);
        if (previousId !== publishId) {
          await client.query(`UPDATE site_publishes SET status = 'superseded' WHERE id = $1`, [previousId]);
        }
        await client.query(`UPDATE site_publishes SET status = 'published' WHERE id = $1`, [publishId]);
        await client.query(
          `UPDATE sites
              SET active_publish_id = $1,
                  status = 'published',
                  updated_at = NOW()
            WHERE id = $2
              AND project_id = $3`,
          [publishId, siteId, projectCtx.projectId],
        );
        await client.query("COMMIT");
        return jsonResponse({ publish: serializePublish({ ...publish, status: "published" }) });
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    })(req, ctx);
  }

  return {
    accessPlatformSite,
    listSites: markResourceTeamResolver(listSites),
    createSite: markResourceTeamResolver(createSite),
    getSite: markResourceTeamResolver(getSite),
    updateSite: markResourceTeamResolver(updateSite),
    listPages: markResourceTeamResolver(listPages),
    createPage: markResourceTeamResolver(createPage),
    updatePageSource: markResourceTeamResolver(updatePageSource),
    listDomains: markResourceTeamResolver(listDomains),
    updateFreeSubdomain: markResourceTeamResolver(updateFreeSubdomain),
    addCustomDomain: markResourceTeamResolver(addCustomDomain),
    verifyCustomDomain: markResourceTeamResolver(verifyCustomDomain),
    setPrimaryDomain: markResourceTeamResolver(setPrimaryDomain),
    deleteCustomDomain: markResourceTeamResolver(deleteCustomDomain),
    listPublishes: markResourceTeamResolver(listPublishes),
    publishSite: markResourceTeamResolver(publishSite),
    rollbackPublish: markResourceTeamResolver(rollbackPublish),
    handlePublicSite: (req: Request) => handlePublicSite(pool, req, options.storage),
  };
}

function validateNewPagePath(raw: unknown, fileName: string): string {
  if (raw == null || raw === "") return defaultPublicPathForSourceFileName(fileName);
  if (typeof raw !== "string") throw new ValidationError("path must be a string");
  return normalizePublicPath(raw);
}

function validateNewPageTitle(raw: unknown, fileName: string): string {
  if (raw == null || raw === "") return titleFromSourceFileName(fileName);
  return validateName(raw);
}

function defaultPublicPathForSourceFileName(fileName: string): string {
  const stem = basename(fileName)
    .replace(/\.html?$/i, "")
    .trim();
  if (!stem || stem.toLowerCase() === "index") return "/";
  return publicPathForPageSlug(pageSlugFromPublicPath(`/${stem}`));
}

function titleFromSourceFileName(fileName: string): string {
  const stem = basename(fileName)
    .replace(/\.html?$/i, "")
    .trim();
  if (!stem || stem.toLowerCase() === "index") return "Home";
  return stem
    .replace(/[-_.]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}
