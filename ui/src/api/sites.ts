/**
 * Project site publishing API wrapper.
 *
 * Uses `request()` for auth, idempotency, retry, and snake↔camel conversion.
 * Schemas live in this file because the v1 UI surface is intentionally scoped
 * to the sites API module; move them to `schemas.ts` when another module
 * consumes the same shapes.
 */

import * as v from "valibot";
import { request } from "./client";

export type SiteStatus = "draft" | "published" | "publish_failed" | "unpublished" | "archived";

/**
 * Why the most recent publish ATTEMPT failed, as a closed code.
 *
 * The server never sends the raw `site_publishes.error`: it carries workspace
 * file names, which are customer data, plus infrastructure text an owner
 * cannot act on. `assetCount` is how many assets that failure named, when it
 * named any.
 */
export type SitePublishFailureReason = "ambiguous_assets" | "infrastructure" | "unknown";

export interface SitePublishFailure {
  reason: SitePublishFailureReason;
  assetCount: number | null;
}
export type SitePageStatus = "ready" | "missing" | "archived";
export type SiteDomainStatus = "pending" | "active" | "disabled";
export type SiteDomainKind = "free_subdomain" | "custom";
export type SitePlatformAccess = "project" | "public";

export interface SitePage {
  id: string;
  siteId: string;
  title: string;
  slug: string;
  path: string;
  status: SitePageStatus;
  sourceRunId: string | null;
  sourcePhase: string | null;
  htmlStoragePath: string | null;
  updatedAt: string;
  publishedAt: string | null;
}

export interface SiteDomain {
  id: string;
  siteId: string;
  hostname: string;
  kind: SiteDomainKind;
  status: SiteDomainStatus;
  isPrimary: boolean;
  verificationToken: string | null;
  dnsTarget: string | null;
  txtName: string | null;
  txtValue: string | null;
  createdAt: string;
  verifiedAt: string | null;
}

export interface ProjectSite {
  id: string;
  projectId: string;
  name: string;
  slug: string;
  status: SiteStatus;
  previewUrl: string | null;
  publishedUrl: string | null;
  primaryDomain: string | null;
  defaultHostname: string | null;
  pageCount: number;
  domainCount: number;
  currentUserCanPublish: boolean;
  platformAccess: SitePlatformAccess;
  /** Whether search engines may index the site's Awesomic address (custom domains are always indexable). */
  searchIndexing: boolean;
  createdAt: string;
  updatedAt: string;
  lastPublishedAt: string | null;
  /** Set only when the latest publish attempt failed; null on a healthy site. */
  lastPublishFailure: SitePublishFailure | null;
  pages?: SitePage[];
  domains?: SiteDomain[];
}

export interface CreateSiteInput {
  name: string;
  rootFileId: string;
}

export interface CreateSitePageInput {
  fileId: string;
  path?: string | null;
  title?: string | null;
}

export interface PublishSiteResult {
  site: ProjectSite;
  publishedUrl: string | null;
}

export interface UpdateSubdomainResult {
  site: ProjectSite;
  domains: SiteDomain[];
}

const SiteStatusSchema = v.picklist(["draft", "published", "publish_failed", "unpublished", "archived"]);
const SitePageStatusSchema = v.picklist(["ready", "missing", "archived"]);
const SiteDomainStatusSchema = v.picklist(["pending", "active", "disabled"]);
const SiteDomainKindSchema = v.picklist(["free_subdomain", "custom"]);
/** Mirrors the worker's `SITE_PLATFORM_ACCESS_VALUES` (site-platform-access.ts); a parity test pins the two. */
export const SITE_PLATFORM_ACCESS_VALUES = ["project", "public"] as const;
const SitePlatformAccessSchema = v.fallback(v.picklist(SITE_PLATFORM_ACCESS_VALUES), "project");

const SitePageSchema = v.object({
  id: v.string(),
  siteId: v.string(),
  title: v.string(),
  slug: v.string(),
  path: v.string(),
  status: SitePageStatusSchema,
  sourceRunId: v.nullable(v.string()),
  sourcePhase: v.nullable(v.string()),
  htmlStoragePath: v.nullable(v.string()),
  updatedAt: v.string(),
  publishedAt: v.nullable(v.string()),
});

const SiteDomainSchema = v.object({
  id: v.string(),
  siteId: v.string(),
  hostname: v.string(),
  kind: SiteDomainKindSchema,
  status: SiteDomainStatusSchema,
  isPrimary: v.boolean(),
  verificationToken: v.nullable(v.string()),
  dnsTarget: v.nullable(v.string()),
  txtName: v.nullable(v.string()),
  txtValue: v.nullable(v.string()),
  createdAt: v.string(),
  verifiedAt: v.nullable(v.string()),
});

const ProjectSiteSchema = v.object({
  id: v.string(),
  projectId: v.string(),
  name: v.string(),
  slug: v.string(),
  status: SiteStatusSchema,
  previewUrl: v.nullable(v.string()),
  publishedUrl: v.nullable(v.string()),
  primaryDomain: v.nullable(v.string()),
  defaultHostname: v.nullable(v.string()),
  pageCount: v.number(),
  domainCount: v.number(),
  currentUserCanPublish: v.boolean(),
  platformAccess: SitePlatformAccessSchema,
  searchIndexing: v.boolean(),
  createdAt: v.string(),
  updatedAt: v.string(),
  lastPublishedAt: v.nullable(v.string()),
  lastPublishFailure: v.nullable(
    v.object({
      reason: v.picklist(["ambiguous_assets", "infrastructure", "unknown"]),
      assetCount: v.nullable(v.number()),
    }),
  ),
  pages: v.optional(v.array(SitePageSchema)),
  domains: v.optional(v.array(SiteDomainSchema)),
});

const SiteListSchema = v.object({
  sites: v.array(ProjectSiteSchema),
});

const SiteSingleSchema = v.object({
  site: ProjectSiteSchema,
});

const SitePagesSchema = v.object({
  pages: v.array(SitePageSchema),
});

const SiteDomainsSchema = v.object({
  domains: v.array(SiteDomainSchema),
});

const SiteDomainSingleSchema = v.object({
  domain: SiteDomainSchema,
});

const UpdateSubdomainResultSchema = v.object({
  site: ProjectSiteSchema,
  domains: v.array(SiteDomainSchema),
});

const PublishSiteResultSchema = v.object({
  site: ProjectSiteSchema,
  publishedUrl: v.nullable(v.string()),
});

export async function listProjectSites(projectId: string): Promise<ProjectSite[]> {
  const { sites } = await request<{ sites: ProjectSite[] }>(`/projects/${projectId}/sites`, {
    schema: SiteListSchema,
  });
  return sites;
}

export async function createProjectSite(projectId: string, input: CreateSiteInput): Promise<ProjectSite> {
  const { site } = await request<{ site: ProjectSite }>(`/projects/${projectId}/sites`, {
    method: "POST",
    body: { ...input },
    schema: SiteSingleSchema,
  });
  return site;
}

export async function getSite(projectId: string, siteId: string): Promise<ProjectSite> {
  const { site } = await request<{ site: ProjectSite }>(`/projects/${projectId}/sites/${siteId}`, {
    schema: SiteSingleSchema,
  });
  return site;
}

export async function listSitePages(projectId: string, siteId: string): Promise<SitePage[]> {
  const { pages } = await request<{ pages: SitePage[] }>(`/projects/${projectId}/sites/${siteId}/pages`, {
    schema: SitePagesSchema,
  });
  return pages;
}

export async function createSitePage(projectId: string, siteId: string, input: CreateSitePageInput): Promise<SitePage> {
  const { page } = await request<{ page: SitePage }>(`/projects/${projectId}/sites/${siteId}/pages`, {
    method: "POST",
    body: { ...input },
    schema: v.object({ page: SitePageSchema }),
  });
  return page;
}

export async function updateSitePageSource(
  projectId: string,
  siteId: string,
  pageId: string,
  fileId: string,
): Promise<SitePage> {
  const { page } = await request<{ page: SitePage }>(`/projects/${projectId}/sites/${siteId}/pages/${pageId}/source`, {
    method: "PATCH",
    body: { fileId },
    schema: v.object({ page: SitePageSchema }),
  });
  return page;
}

export async function listSiteDomains(projectId: string, siteId: string): Promise<SiteDomain[]> {
  const { domains } = await request<{ domains: SiteDomain[] }>(`/projects/${projectId}/sites/${siteId}/domains`, {
    schema: SiteDomainsSchema,
  });
  return domains;
}

export async function updateSiteSubdomain(
  projectId: string,
  siteId: string,
  slug: string,
): Promise<UpdateSubdomainResult> {
  return request<UpdateSubdomainResult>(`/projects/${projectId}/sites/${siteId}/subdomain`, {
    method: "PATCH",
    body: { slug },
    schema: UpdateSubdomainResultSchema,
  });
}

export async function updateSitePlatformAccess(
  projectId: string,
  siteId: string,
  platformAccess: SitePlatformAccess,
): Promise<ProjectSite> {
  const { site } = await request<{ site: ProjectSite }>(`/projects/${projectId}/sites/${siteId}`, {
    method: "PATCH",
    body: { platformAccess },
    schema: SiteSingleSchema,
  });
  return site;
}

export async function updateSiteSearchIndexing(
  projectId: string,
  siteId: string,
  searchIndexing: boolean,
): Promise<ProjectSite> {
  const { site } = await request<{ site: ProjectSite }>(`/projects/${projectId}/sites/${siteId}`, {
    method: "PATCH",
    body: { searchIndexing },
    schema: SiteSingleSchema,
  });
  return site;
}

export async function addSiteDomain(projectId: string, siteId: string, hostname: string): Promise<SiteDomain> {
  const { domain } = await request<{ domain: SiteDomain }>(`/projects/${projectId}/sites/${siteId}/domains`, {
    method: "POST",
    body: { hostname },
    schema: SiteDomainSingleSchema,
  });
  return domain;
}

export async function verifySiteDomain(projectId: string, siteId: string, domainId: string): Promise<SiteDomain> {
  const { domain } = await request<{ domain: SiteDomain }>(
    `/projects/${projectId}/sites/${siteId}/domains/${domainId}/verify`,
    {
      method: "POST",
      schema: SiteDomainSingleSchema,
    },
  );
  return domain;
}

export async function setPrimarySiteDomain(projectId: string, siteId: string, domainId: string): Promise<SiteDomain[]> {
  const { domains } = await request<{ domains: SiteDomain[] }>(
    `/projects/${projectId}/sites/${siteId}/domains/${domainId}/primary`,
    {
      method: "POST",
      schema: SiteDomainsSchema,
    },
  );
  return domains;
}

export async function deleteSiteDomain(projectId: string, siteId: string, domainId: string): Promise<SiteDomain[]> {
  const { domains } = await request<{ domains: SiteDomain[] }>(
    `/projects/${projectId}/sites/${siteId}/domains/${domainId}`,
    {
      method: "DELETE",
      schema: SiteDomainsSchema,
    },
  );
  return domains;
}

export async function publishSite(projectId: string, siteId: string): Promise<PublishSiteResult> {
  return request<PublishSiteResult>(`/projects/${projectId}/sites/${siteId}/publishes`, {
    method: "POST",
    schema: PublishSiteResultSchema,
  });
}
