import { dirname, extname, normalize } from "node:path";
import { sitePublishFolderIncompleteMessage } from "@/agent/capabilities/site-publish-folder-incomplete.ts";
import { emitSitePublishAssetFailureEvents } from "@/agent/site-publish-failure-observability.ts";
import {
  AmbiguousSitePublishAssetsError,
  autoPublishStudioSite,
  createGeneratedArtifactSiteForAgent,
  folderSavedVersionWarning,
  missingSiteAssetsWarning,
  SITE_PUBLISH_ASSET_GRAPH_TRUNCATED_WARNING_CODE,
  type SitePublishWarning,
  sitePublishSourcePath,
} from "@/api/lib/site-auto-publish.ts";
import { siteHostUrl } from "@/api/lib/site-path-links.ts";
import { renameProjectFreeSubdomain } from "@/api/lib/site-project-subdomain.ts";
import {
  normalizeSitePublishRelativePath,
  siteRootDirOf,
  siteRootRelativeRefPath,
} from "@/api/lib/site-publish-path.ts";
import {
  resolveSitePublishHomepageSource,
  resolveSitePublishSourceFiles,
} from "@/api/lib/site-publish-source-files.ts";
import {
  SITE_PLATFORM_ACCESS_PUBLIC,
  SITE_PLATFORM_ACCESS_VALUES,
  type SitePlatformAccess,
} from "@/api/routes/site-platform-access.ts";
import {
  assertProjectFile,
  assertSiteHasNoActiveCustomDomain,
  hasActiveCustomDomain,
  listPagesForSite,
  listSitesForProject,
  resolveProjectHtmlFileByPath,
  SITE_CUSTOM_DOMAIN_REFUSAL,
  type SitePageRow,
  type SiteRow,
  type SourceFileRow,
  serializePage,
  serializeSite,
  upsertSitePageForAgent,
} from "@/api/routes/sites-helpers.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProjectFileSyncScope } from "@/project-files/agent-project-file-sync.ts";
import { copyFolderFromDriveIntoFiles, DriveFolderCopyIncompleteError } from "@/project-files/drive-write-through.ts";
import { resolveProjectFilePaths } from "@/project-files/project-file-path.ts";
import {
  accessRoleAllows,
  authorizeProjectForActor,
  type ProjectAccessRole,
  type ProjectCapability,
} from "@/projects/collaboration.ts";
import { ForbiddenError, NotFoundError, ValidationError, WorkerError } from "@/shared/errors.ts";
import { extractLocalAssetRefs, extractLocalCssAssetRefs } from "@/shared/html-asset-refs.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("site-management-tool");

export const SITE_PUBLISH_FOLDER_INCOMPLETE_CODE = "SITE_PUBLISH_FOLDER_INCOMPLETE";

export type SiteManagementDeps = {
  pool: PgPool;
  scope: ProjectFileSyncScope & { projectId: string };
  projectWorkspaceFile?: (path: string) => Promise<Uint8Array | void>;
  /**
   * Shares the calling chat's own files in a folder with the project group
   * before the folder is copied from the project Drive (the sandbox broker's
   * `createHostSiteManagementFolderSharer`); absent where no chat VM holds them.
   */
  shareFolderWithProject?: (folder: string) => Promise<void>;
  /** Test seam; production copies through `copyFolderFromDriveIntoFiles`. */
  copyFolderFromDrive?: (folder: string) => Promise<boolean>;
};
export type SiteManagementOperations = {
  authorizeProject: (
    pool: PgPool,
    scope: ProjectFileSyncScope & { projectId: string },
    capability: ProjectCapability,
  ) => Promise<ProjectAccessRole>;
  listSites: (pool: PgPool, projectId: string) => Promise<SiteRow[]>;
  listPages: (pool: PgPool, siteId: string) => Promise<SitePageRow[]>;
  assertFile: (pool: PgPool, projectId: string, fileId: string) => Promise<SourceFileRow>;
  resolveFile: (pool: PgPool, projectId: string, filePath: string) => Promise<SourceFileRow | null>;
  resolvePublishSources: typeof resolveSitePublishSourceFiles;
  resolveHomepageSource: typeof resolveSitePublishHomepageSource;
  resolveFilePaths: typeof resolveProjectFilePaths;
  assertNoCustomDomain: (pool: PgPool, siteId: string) => Promise<void>;
  hasCustomDomain: (pool: PgPool, siteIds: readonly string[]) => Promise<boolean>;
  createSite: (
    pool: PgPool,
    args: { projectId: string; sourceFile: SourceFileRow; userId: string | null },
  ) => Promise<string>;
  upsertPage: (
    pool: PgPool,
    args: { projectId: string; siteId: string; fileId: string; path: string; title?: string },
  ) => Promise<SitePageRow>;
  setPublishRoot: (pool: PgPool, projectId: string, siteId: string, publishRoot: string | null) => Promise<void>;
  setPlatformAccess: (pool: PgPool, projectId: string, siteId: string, access: SitePlatformAccess) => Promise<void>;
  renameFreeSubdomain: typeof renameProjectFreeSubdomain;
  publish: typeof autoPublishStudioSite;
};

const defaultOperations: SiteManagementOperations = {
  authorizeProject: (pool, scope) =>
    authorizeProjectForActor(pool, scope.projectId, {
      userId: scope.actorUserId,
      userRole: scope.actorUserRole,
      // The task's team id remains part of runtime scope even after its creator
      // leaves that team. Only carry it into authorization while the scope
      // loader found a current membership row.
      teamId: scope.actorTeamRole ? scope.teamId : null,
      teamRole: scope.actorTeamRole,
    }),
  listSites: listSitesForProject,
  listPages: listPagesForSite,
  assertFile: assertProjectFile,
  resolveFile: resolveProjectHtmlFileByPath,
  resolvePublishSources: resolveSitePublishSourceFiles,
  resolveHomepageSource: resolveSitePublishHomepageSource,
  resolveFilePaths: resolveProjectFilePaths,
  assertNoCustomDomain: assertSiteHasNoActiveCustomDomain,
  hasCustomDomain: hasActiveCustomDomain,
  createSite: createGeneratedArtifactSiteForAgent,
  upsertPage: upsertSitePageForAgent,
  setPublishRoot: async (pool, projectId, siteId, publishRoot) => {
    await pool.query(`UPDATE sites SET publish_root = $1, updated_at = NOW() WHERE id = $2 AND project_id = $3`, [
      publishRoot,
      siteId,
      projectId,
    ]);
  },
  setPlatformAccess: async (pool, projectId, siteId, access) => {
    const res = await pool.query(
      `UPDATE sites SET platform_access = $1, updated_at = NOW() WHERE id = $2 AND project_id = $3`,
      [access, siteId, projectId],
    );
    if (res.rowCount === 0) throw new NotFoundError("site", siteId);
  },
  renameFreeSubdomain: renameProjectFreeSubdomain,
  publish: autoPublishStudioSite,
};

const SITE_PUBLISH_PROJECTED_FILE_LIMIT = 500;

function consolidateSitePublishWarnings(warnings: SitePublishWarning[]): SitePublishWarning[] {
  const missingAssets = warnings.flatMap((warning) =>
    warning.code === "MISSING_SITE_ASSETS" ? warning.missing_assets : [],
  );
  const consolidated: SitePublishWarning[] = warnings.filter((warning) => warning.code !== "MISSING_SITE_ASSETS");
  if (missingAssets.length > 0) consolidated.unshift(missingSiteAssetsWarning(missingAssets));
  return consolidated;
}

function managedFreeSite(sites: SiteRow[]): SiteRow | null {
  return sites.find((site) => site.default_hostname !== null) ?? null;
}

export function createSiteManagementService(deps: SiteManagementDeps, operations = defaultOperations) {
  async function requireProjectAccess(capability: ProjectCapability): Promise<ProjectAccessRole> {
    const role = await operations.authorizeProject(deps.pool, deps.scope, capability);
    if (!accessRoleAllows(role, capability)) {
      throw new ForbiddenError(`The task creator does not have ${capability} access to this project`);
    }
    return role;
  }

  /** True when Files now holds the folder exactly as the Drive has it; false when Files is the project's truth. */
  async function copyPublishFolder(folder: string): Promise<boolean> {
    // The Drive copy reads as the project's app user, and the chat's files it
    // moved or unzipped this turn reach the project group only at its turn end.
    // A share that fails leaves the copy to name each file it still cannot read.
    await deps.shareFolderWithProject?.(folder).catch((error: unknown) =>
      log.warn("site publish folder share failed", {
        session_id: deps.scope.sessionId,
        error_name: error instanceof Error ? error.name : typeof error,
        // Studio-authored (a dead VM, a refused path, the walk's exit code); never file contents.
        error_message: (error instanceof Error ? error.message : String(error)).slice(0, 300),
      }),
    );
    try {
      return await (deps.copyFolderFromDrive ?? ((path) => copyFolderFromDriveIntoFiles(deps.scope.projectId, path)))(
        folder,
      );
    } catch (error) {
      if (!(error instanceof DriveFolderCopyIncompleteError)) throw error;
      throw new WorkerError(
        sitePublishFolderIncompleteMessage(folder, error.leftBehind),
        SITE_PUBLISH_FOLDER_INCOMPLETE_CODE,
        409,
      );
    }
  }

  function resolveWorkspaceAssetPath(sourcePath: string, ref: string, siteRootDir: string): string {
    const resolved = ref.startsWith("/")
      ? siteRootRelativeRefPath(ref, siteRootDir)
      : normalize(`${dirname(sourcePath)}/${ref}`);
    return normalizeSitePublishRelativePath(resolved);
  }

  async function projectCurrentSiteFiles(
    sourcePaths: string[],
    siteRootDir: string,
  ): Promise<{ projected: boolean; warnings: SitePublishWarning[] }> {
    if (!deps.projectWorkspaceFile) return { projected: false, warnings: [] };
    const queue: Array<{ path: string; kind: "html" | "css" | "asset" }> = [];
    const queued = new Set<string>();
    const missingDependencies: string[] = [];
    let graphTruncated = false;
    for (const sourcePath of sourcePaths) {
      if (queue.length >= SITE_PUBLISH_PROJECTED_FILE_LIMIT) {
        graphTruncated = true;
        break;
      }
      const path = normalizeSitePublishRelativePath(sourcePath);
      if (!queued.has(path)) {
        queued.add(path);
        queue.push({ path, kind: "html" });
      }
    }

    for (let index = 0; index < queue.length; index++) {
      const current = queue[index];
      if (!current) continue;
      let bytes: Uint8Array | undefined;
      try {
        const projected = await deps.projectWorkspaceFile(current.path);
        bytes = projected || undefined;
      } catch (error) {
        if (current.kind !== "html" && error instanceof NotFoundError) {
          missingDependencies.push(current.path);
          continue;
        }
        throw error;
      }
      if (!bytes) {
        if (current.kind !== "html") {
          missingDependencies.push(current.path);
          continue;
        }
        throw new NotFoundError("workspace file", current.path);
      }
      if (current.kind === "asset") continue;
      const text = new TextDecoder().decode(bytes);
      const refs =
        current.kind === "css"
          ? extractLocalCssAssetRefs(text, { sourcePath: current.path, includeRootAbsolute: true })
          : extractLocalAssetRefs(text, { sourcePath: current.path, includeRootAbsolute: true });
      for (const ref of refs) {
        if (queue.length >= SITE_PUBLISH_PROJECTED_FILE_LIMIT) {
          graphTruncated = true;
          break;
        }
        const path = resolveWorkspaceAssetPath(current.path, ref, siteRootDir);
        if (queued.has(path)) continue;
        queued.add(path);
        queue.push({ path, kind: extname(path).toLowerCase() === ".css" ? "css" : "asset" });
      }
    }
    if (missingDependencies.length > 0) {
      emitSitePublishAssetFailureEvents(log, {
        taskId: deps.scope.taskId,
        sessionId: deps.scope.sessionId,
        missingAssets: missingDependencies,
      });
    }
    const warnings: SitePublishWarning[] =
      missingDependencies.length > 0 ? [missingSiteAssetsWarning(missingDependencies)] : [];
    if (graphTruncated) {
      warnings.push({
        code: SITE_PUBLISH_ASSET_GRAPH_TRUNCATED_WARNING_CODE,
        message: "The site asset graph reached its projection limit; collected files were still published.",
        projected_file_limit: SITE_PUBLISH_PROJECTED_FILE_LIMIT,
      });
    }
    return {
      projected: queue.length > 0,
      warnings,
    };
  }

  async function resolveInputFile(rawPath: string): Promise<SourceFileRow> {
    const filePath = normalizeSitePublishRelativePath(rawPath);
    if (deps.projectWorkspaceFile) {
      await deps.projectWorkspaceFile(filePath);
    }
    const file = await operations.resolveFile(deps.pool, deps.scope.projectId, filePath);
    if (!file) throw new NotFoundError("file", filePath);
    return operations.assertFile(deps.pool, deps.scope.projectId, file.id);
  }

  async function managedSite(loadCreateSource?: () => Promise<SourceFileRow>): Promise<SiteRow> {
    const sites = await operations.listSites(deps.pool, deps.scope.projectId);
    const existing = managedFreeSite(sites);
    if (existing) return existing;
    if (sites.length > 0) {
      // A custom domain made primary leaves the free subdomain non-primary, so
      // no site reads as the free one: refuse for the custom domain, the real cause.
      const siteIds = sites.map((site) => site.id);
      if (await operations.hasCustomDomain(deps.pool, siteIds)) throw new ValidationError(SITE_CUSTOM_DOMAIN_REFUSAL);
      throw new ValidationError("agent site management requires the project's free Studio subdomain site");
    }
    if (!loadCreateSource) throw new NotFoundError("site", "current_project");
    const source = await loadCreateSource();
    const id = await operations.createSite(deps.pool, {
      projectId: deps.scope.projectId,
      sourceFile: source,
      userId: deps.scope.actorUserId,
    });
    const created = (await operations.listSites(deps.pool, deps.scope.projectId)).find((site) => site.id === id);
    if (!created) throw new NotFoundError("site", id);
    return created;
  }

  async function receipt(
    status: string,
    publishId: string | null = null,
    targetSite?: SiteRow | null,
    warnings: SitePublishWarning[] = [],
  ) {
    const site = targetSite ?? managedFreeSite(await operations.listSites(deps.pool, deps.scope.projectId));
    const pages = site ? await operations.listPages(deps.pool, site.id) : [];
    const liveHost = site?.primary_domain && site.active_publish_id ? site.primary_domain : null;
    return {
      status,
      publish_id: publishId,
      live_url: liveHost ? siteHostUrl(liveHost) : null,
      // Who can open the free link; it gates nothing on a custom domain, so a
      // custom-domain outcome reports none rather than a misleading "project".
      platform_access: site?.default_hostname && status !== "skipped_custom_domain" ? site.platform_access : null,
      pages: pages.map((page) => ({
        path: page.path,
        live_url: liveHost ? siteHostUrl(liveHost, page.path) : null,
      })),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  return {
    async siteStatus() {
      const projectRole = await requireProjectAccess("view");
      const sites = await operations.listSites(deps.pool, deps.scope.projectId);
      const site = managedFreeSite(sites) ?? sites[0] ?? null;
      const hasCustomDomain = site ? await operations.hasCustomDomain(deps.pool, [site.id]) : false;
      return {
        has_site: Boolean(site),
        site: site
          ? {
              ...serializeSite(site, projectRole),
              agent_manageable: site.default_hostname !== null && !hasCustomDomain,
              ...(site.default_hostname === null || hasCustomDomain
                ? { mutation_status: "refused_custom_domain" }
                : {}),
            }
          : null,
        pages: site ? (await operations.listPages(deps.pool, site.id)).map(serializePage) : [],
      };
    },
    async addOrUpdatePage(input: { filePath: string; pagePath?: string; title?: string }) {
      await requireProjectAccess("edit");
      let source: SourceFileRow | null = null;
      const site = await managedSite(async () => (source = await resolveInputFile(input.filePath)));
      await operations.assertNoCustomDomain(deps.pool, site.id);
      source ??= await resolveInputFile(input.filePath);
      const page = await operations.upsertPage(deps.pool, {
        projectId: deps.scope.projectId,
        siteId: site.id,
        fileId: source.id,
        path: input.pagePath ?? "/",
        title: input.title,
      });
      return {
        page: serializePage(page),
        resolved_source_path: normalizeSitePublishRelativePath(input.filePath),
        site_preview_url: site.default_hostname ? siteHostUrl(site.default_hostname) : null,
      };
    },
    async setPageSource(input: { pagePath: string; filePath: string }) {
      await requireProjectAccess("edit");
      const site = await managedSite();
      await operations.assertNoCustomDomain(deps.pool, site.id);
      const existing = (await operations.listPages(deps.pool, site.id)).find((page) => page.path === input.pagePath);
      if (!existing) throw new NotFoundError("page", input.pagePath);
      const source = await resolveInputFile(input.filePath);
      const page = await operations.upsertPage(deps.pool, {
        projectId: deps.scope.projectId,
        siteId: site.id,
        fileId: source.id,
        path: input.pagePath,
      });
      return {
        page: serializePage(page),
        resolved_source_path: normalizeSitePublishRelativePath(input.filePath),
        site_preview_url: site.default_hostname ? siteHostUrl(site.default_hostname) : null,
      };
    },
    async publishSite(input: { publishRoot?: string | null } = {}) {
      await requireProjectAccess("edit");
      const sites = await operations.listSites(deps.pool, deps.scope.projectId);
      const site = managedFreeSite(sites);
      if (!site) {
        const customSite = sites[0] ?? null;
        return customSite ? receipt("skipped_custom_domain", null, customSite) : receipt("no_site");
      }
      if (await operations.hasCustomDomain(deps.pool, [site.id])) {
        return receipt("skipped_custom_domain", null, site);
      }
      // A folder publish reads Files, which lags the project's Drive until the
      // turn ends: on a Drive the whole folder is copied first, so the site
      // never goes live as a new homepage without its assets.
      let copiedFromDrive = false;
      if (Object.hasOwn(input, "publishRoot")) {
        const publishRoot =
          input.publishRoot === null ? null : normalizeSitePublishRelativePath(input.publishRoot ?? "");
        // A folder without its homepage would be saved and then fail every later
        // publish, so it is refused here, before it becomes the site's root.
        if (publishRoot) {
          copiedFromDrive = await copyPublishFolder(publishRoot);
          if (!copiedFromDrive) {
            if (deps.projectWorkspaceFile) await deps.projectWorkspaceFile(`${publishRoot}/index.html`);
          } else if (!(await operations.resolveFile(deps.pool, deps.scope.projectId, `${publishRoot}/index.html`))) {
            throw new NotFoundError("file", `${publishRoot}/index.html`);
          }
        }
        await operations.setPublishRoot(deps.pool, deps.scope.projectId, site.id, publishRoot);
        site.publish_root = publishRoot;
      } else if (site.publish_root) {
        copiedFromDrive = await copyPublishFolder(site.publish_root);
      }
      if (site.publish_root) {
        try {
          const result = await operations.publish({
            pool: deps.pool,
            teamId: deps.scope.teamId,
            projectId: deps.scope.projectId,
            siteId: site.id,
            userId: deps.scope.actorUserId,
          });
          // Off the Drive a folder publish reads the folder's saved files, and an
          // agent calls it mid-turn, before the turn's own writes are saved. The
          // agent has to know that, or it reports the build it just made as live.
          return receipt(result.status, "publishId" in result ? result.publishId : null, site, [
            ...("warnings" in result ? (result.warnings ?? []) : []),
            ...(result.status === "published" && !copiedFromDrive ? [folderSavedVersionWarning()] : []),
          ]);
        } catch (error) {
          if (error instanceof AmbiguousSitePublishAssetsError) {
            emitSitePublishAssetFailureEvents(log, {
              taskId: deps.scope.taskId,
              sessionId: deps.scope.sessionId,
              ambiguousAssets: error.ambiguous_assets,
            });
          }
          throw error;
        }
      }
      const pages = await operations.listPages(deps.pool, site.id);
      const homepageSource = await operations.resolveHomepageSource(deps.pool, deps.scope.projectId, {
        rootFileId: site.root_file_id,
        homepagePath: site.homepage_path || "/",
        pages,
      });
      const pageSourceFileIds = pages.flatMap((page) => {
        const pageMetadata =
          page.metadata && typeof page.metadata === "object" ? (page.metadata as Record<string, unknown>) : {};
        return typeof pageMetadata.source_file_id === "string" ? [pageMetadata.source_file_id] : [];
      });
      const requestedSourceFileIds = [...new Set([homepageSource.requestedFileId, ...pageSourceFileIds])];
      const currentSourceByRequestedId = await operations.resolvePublishSources(
        deps.pool,
        deps.scope.projectId,
        requestedSourceFileIds.filter((requestedId) => requestedId !== homepageSource.requestedFileId),
      );
      currentSourceByRequestedId.set(homepageSource.requestedFileId, homepageSource.file);
      const currentSourceFile = homepageSource.file;
      const currentSources = [
        ...new Map(
          [currentSourceFile, ...currentSourceByRequestedId.values()].map((source) => [source.id, source]),
        ).values(),
      ].filter((source) => homepageSource.mode !== "configured_snapshot" || source.id !== currentSourceFile.id);
      const currentPathByFileId = await operations.resolveFilePaths(
        deps.pool,
        deps.scope.projectId,
        currentSources.map((source) => ({ ...source, parent_folder_id: source.parent_folder_id ?? null })),
      );
      const sourcePaths = currentSources.map((source) => {
        const path = currentPathByFileId.get(source.id);
        if (!path) throw new NotFoundError("file", source.id);
        return path;
      });
      try {
        // The folder holding every page, as the publish computes it. A configured
        // homepage snapshot has no live path, so its recorded one stands in.
        const siteRootDir = siteRootDirOf(
          [...currentSourceByRequestedId.values()].flatMap(
            (source) => currentPathByFileId.get(source.id) ?? sitePublishSourcePath(source) ?? [],
          ),
        );
        const projection = await projectCurrentSiteFiles(sourcePaths, siteRootDir);
        const result = await operations.publish({
          pool: deps.pool,
          teamId: deps.scope.teamId,
          projectId: deps.scope.projectId,
          siteId: site.id,
          sourceFileId: currentSourceFile.id,
          userId: deps.scope.actorUserId,
          workspaceFilesProjected: projection.projected,
          configuredHomepageSource: homepageSource,
        });
        return receipt(
          result.status,
          "publishId" in result ? result.publishId : null,
          undefined,
          consolidateSitePublishWarnings([
            ...projection.warnings,
            ...("warnings" in result ? (result.warnings ?? []) : []),
          ]),
        );
      } catch (error) {
        if (error instanceof AmbiguousSitePublishAssetsError) {
          emitSitePublishAssetFailureEvents(log, {
            taskId: deps.scope.taskId,
            sessionId: deps.scope.sessionId,
            ambiguousAssets: error.ambiguous_assets,
          });
        }
        throw error;
      }
    },
    async setSiteAccess(input: { access: string }) {
      // Named members only: a value added to `sites.platform_access` later must
      // be admitted here on purpose, never by passing through.
      if (!(SITE_PLATFORM_ACCESS_VALUES as readonly string[]).includes(input.access)) {
        throw new ValidationError("access must be project or public");
      }
      const access = input.access as SitePlatformAccess;
      await requireProjectAccess("edit");
      const site = await managedSite();
      await operations.assertNoCustomDomain(deps.pool, site.id);
      await operations.setPlatformAccess(deps.pool, deps.scope.projectId, site.id, access);
      return {
        platform_access: access,
        link: site.default_hostname ? siteHostUrl(site.default_hostname) : null,
        published: Boolean(site.active_publish_id),
        // A public site whose "Show in search engines" switch is on is indexed at once;
        // the switch keeps its value while the site is members-only.
        shows_in_search_engines: access === SITE_PLATFORM_ACCESS_PUBLIC && site.search_indexing,
      };
    },
    async renameSiteLink(input: { slug: string }) {
      await requireProjectAccess("edit");
      const site = await managedSite();
      await operations.assertNoCustomDomain(deps.pool, site.id);
      const hostname = await operations.renameFreeSubdomain(deps.pool, {
        projectId: deps.scope.projectId,
        siteId: site.id,
        slug: input.slug,
      });
      return {
        link: siteHostUrl(hostname),
        previous_link: site.default_hostname ? siteHostUrl(site.default_hostname) : null,
        platform_access: site.platform_access,
        published: Boolean(site.active_publish_id),
      };
    },
  };
}
