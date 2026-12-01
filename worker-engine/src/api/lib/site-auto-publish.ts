import { randomUUID } from "node:crypto";
import { basename, dirname, normalize } from "node:path";
import { isClaimedProjectWorkspace } from "@/agent/workspace.ts";
import type { PgPool } from "@/db/pool.ts";
import { isProjectFilesWriteOnDrive } from "@/project-files/drive-write-through.ts";
import { resolveProjectFilePathEntries } from "@/project-files/project-file-path.ts";
import { extractLocalAssetRefs, extractLocalCssAssetRefs } from "@/shared/html-asset-refs.ts";
import { getStorageDriver, type StorageDriver } from "@/storage/index.ts";
import { hostnameFromSiteSlug } from "./site-domain-helpers.ts";
import { siteHostUrl } from "./site-path-links.ts";
import {
  findProjectFreeSubdomainSiteId,
  insertProjectFreeSubdomainIfMissing,
  lockProjectFreeSubdomain,
} from "./site-project-subdomain.ts";
import { AmbiguousSitePublishAssetsError, type SitePublishAddressConflict } from "./site-publish-errors.ts";
import {
  archiveSitePagesOutsidePublish,
  loadLiveSitePublishFiles,
  materializeSitePublishAssets,
  materializeSitePublishPages,
  resolvePageSourceStoragePath,
  type SitePublishConfiguredAsset,
  type SitePublishContext,
  type SitePublishPageSnapshot,
  type SitePublishSourceFile,
} from "./site-publish-pages.ts";
import {
  contentWrittenAtUs,
  currentVersionWrittenUsSql,
  distinctSitePublishPageRows,
  isFolderIndexSitePage,
  latestFolderChainClaim,
  sitePagePublicDir,
  sitePublishPageRowPath,
  siteRootDirOf,
  siteRootRelativeRefPath,
} from "./site-publish-path.ts";
import {
  listSitePublishRootFiles,
  materializeSelectedSitePublishRoot,
  mergeConfiguredSitePages,
} from "./site-publish-root.ts";
import {
  isSitePublishSourceUnavailableError,
  resolveSitePublishSourceFiles,
  type SitePublishHomepageResolution,
  type SitePublishSourceFileRow,
} from "./site-publish-source-files.ts";
import { slugifySiteName } from "./site-slug-helpers.ts";

interface SourceFileRow {
  id: string;
  name?: string;
  mime_type?: string | null;
  storage_path: string | null;
  size_bytes: number | string | null;
  source_run_id: string | null;
  metadata: unknown;
  parent_folder_id?: string | null;
}

interface SiteRow {
  id: string;
  slug: string;
  root_file_id: string | null;
  homepage_path: string;
  publish_root: string | null;
  active_publish_id: string | null;
}

interface SitePageRow {
  slug: string;
  path: string;
  title: string;
  source_run_id: string | null;
  source_phase: string | null;
  html_storage_path: string | null;
  status: string;
  metadata: unknown;
}

interface ConfiguredSitePublishPageRow {
  slug: string;
  path: string;
  title: string;
  source_run_id: string | null;
  source_phase: string | null;
  html_storage_path: string | null;
  status: string;
  metadata: unknown;
}

interface SiteAssetFileRow {
  id: string;
  name: string;
  parent_folder_id: string | null;
  source_path: string | null;
  mime_type: string | null;
  storage_path: string | null;
  size_bytes: number | string | null;
  source_run_id: string | null;
  metadata: unknown;
  /** When the current version's bytes were written, in epoch microseconds. */
  current_version_written_us: string | null;
}

interface PendingAssetRef {
  name: string;
  publicPath: string;
}

interface ResolvedSiteAssetFile {
  row: SiteAssetFileRow;
  sourcePath: string;
}

/** The free link's root URL with a trailing slash, in subdomain or path mode. */
function siteRootUrl(slug: string): string {
  const url = siteHostUrl(hostnameFromSiteSlug(slug));
  return url.endsWith("/") ? url : `${url}/`;
}

type WorkspaceSync = typeof import("@/agent/workspace-sync.ts").syncWorkspaceToProjectFiles;

export const MISSING_SITE_ASSETS_ERROR_CODE = "MISSING_SITE_ASSETS";
export const SITE_PUBLISH_ASSET_GRAPH_TRUNCATED_WARNING_CODE = "SITE_PUBLISH_ASSET_GRAPH_TRUNCATED";
export const SITE_PUBLISH_FOLDER_SAVED_VERSION_WARNING_CODE = "SITE_PUBLISH_FOLDER_SAVED_VERSION";
export { AMBIGUOUS_SITE_ASSETS_ERROR_CODE, AmbiguousSitePublishAssetsError } from "./site-publish-errors.ts";

export type SitePublishWarning =
  | {
      code: typeof MISSING_SITE_ASSETS_ERROR_CODE;
      message: "Some referenced assets are unavailable and may return 404.";
      missing_assets: string[];
    }
  | {
      code: typeof SITE_PUBLISH_ASSET_GRAPH_TRUNCATED_WARNING_CODE;
      message: "The site asset graph reached its projection limit; collected files were still published.";
      projected_file_limit: number;
    }
  | {
      code: typeof SITE_PUBLISH_FOLDER_SAVED_VERSION_WARNING_CODE;
      message: "Published the folder's saved files, so files this turn changed there may not be live yet; they are saved and republished automatically when this turn finishes. Tell the user in plain words, without this code: the site updates by itself a few seconds after your reply, and if it still shows the old version they can ask you to publish again.";
    };

export function missingSiteAssetsWarning(missingAssets: readonly string[]): SitePublishWarning {
  return {
    code: MISSING_SITE_ASSETS_ERROR_CODE,
    message: "Some referenced assets are unavailable and may return 404.",
    missing_assets: [...new Set(missingAssets)].sort(),
  };
}

/** An agent's folder publish serves saved files, which may predate its own turn. */
export function folderSavedVersionWarning(): SitePublishWarning {
  return {
    code: SITE_PUBLISH_FOLDER_SAVED_VERSION_WARNING_CODE,
    message:
      "Published the folder's saved files, so files this turn changed there may not be live yet; they are saved and republished automatically when this turn finishes. Tell the user in plain words, without this code: the site updates by itself a few seconds after your reply, and if it still shows the old version they can ask you to publish again.",
  };
}

export interface AutoPublishStudioSiteArgs {
  pool: PgPool;
  teamId: string;
  projectId: string;
  siteId: string;
  sourceFileId?: string;
  userId: string | null;
  storage?: StorageDriver;
  workspaceFilesProjected?: boolean;
  configuredHomepageSource?: SitePublishHomepageResolution;
}

export type AutoPublishStudioSiteResult =
  | { status: "published"; publishId: string; siteId: string; url: string; warnings?: SitePublishWarning[] }
  /** This attempt lost the CAS; its id is exact, while the live URL belongs to the winner. */
  | { status: "superseded"; publishId: string; siteId: string; warnings?: SitePublishWarning[] }
  | { status: "skipped_custom_domain" }
  | { status: "skipped_missing_site" };

export type AutoPublishGeneratedArtifactSiteResult =
  | AutoPublishStudioSiteResult
  | { status: "skipped_non_html" }
  | { status: "skipped_missing_source" };

export interface AutoPublishGeneratedArtifactSiteArgs {
  pool: PgPool;
  teamId: string;
  projectId: string;
  sourceFileId: string;
  userId: string | null;
  storage?: StorageDriver;
}

function toJsonObject(raw: unknown): Record<string, unknown> {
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

export async function materializeConfiguredSitePublishPages(args: {
  pool: PgPool;
  projectId: string;
  storage: StorageDriver;
  sourceFile: SitePublishSourceFile;
  configuredPages: ConfiguredSitePublishPageRow[];
  context: SitePublishContext;
  skipUnavailableSources?: boolean;
  fallbackToSourceWhenEmpty?: boolean;
}): Promise<{
  pages: SitePublishPageSnapshot[];
  sourceByRequestedId: Map<string, SitePublishSourceFileRow>;
}> {
  const pageSourceFileIds = args.configuredPages
    .map((page) => {
      const id = toJsonObject(page.metadata).source_file_id;
      return typeof id === "string" ? id : null;
    })
    .filter((id): id is string => id !== null);
  const requestedSourceFileIds = [...new Set(pageSourceFileIds)].filter((id) => id !== args.sourceFile.id);
  const sourceByRequestedId = new Map<string, SitePublishSourceFileRow>();

  if (args.skipUnavailableSources) {
    try {
      const resolved = await resolveSitePublishSourceFiles(args.pool, args.projectId, requestedSourceFileIds, {
        tolerateUnavailable: true,
      });
      for (const [requestedId, source] of resolved) sourceByRequestedId.set(requestedId, source);
    } catch (error) {
      if (!isSitePublishSourceUnavailableError(error)) throw error;
    }
  } else {
    const resolved = await resolveSitePublishSourceFiles(args.pool, args.projectId, requestedSourceFileIds).catch(
      (error: unknown) => {
        if (!isSitePublishSourceUnavailableError(error)) throw error;
        const page = args.configuredPages.find((row) => toJsonObject(row.metadata).source_file_id === error.fileId);
        throw page ? error.onPage(page.path) : error;
      },
    );
    for (const [requestedId, source] of resolved) sourceByRequestedId.set(requestedId, source);
  }

  const liveStorageByFileId = new Map<string, string>();
  if (args.sourceFile.storage_path) liveStorageByFileId.set(args.sourceFile.id, args.sourceFile.storage_path);
  for (const [requestedId, configuredSource] of sourceByRequestedId) {
    if (configuredSource.storage_path) liveStorageByFileId.set(requestedId, configuredSource.storage_path);
  }

  // In a folder publish (the only caller of skipUnavailableSources) the folder
  // owns its pages. A page registered on purpose carries its source file; a row
  // without one is the previous publish's mirror of what it served, holding
  // that version's storage key. Letting the mirror through republished every
  // folder page at its first version, however often the page was edited.
  const configuredPages = args.configuredPages.filter((page) => {
    if (!args.skipUnavailableSources) return true;
    const sourceFileId = toJsonObject(page.metadata).source_file_id;
    return (
      typeof sourceFileId === "string" && (sourceFileId === args.sourceFile.id || sourceByRequestedId.has(sourceFileId))
    );
  });
  if (configuredPages.length === 0 && args.fallbackToSourceWhenEmpty === false) {
    return { pages: [], sourceByRequestedId };
  }

  const pages = await materializeSitePublishPages({
    storage: args.storage,
    sourceFile: args.sourceFile,
    configuredPages: configuredPages.map((page) => {
      const sourceFileId = toJsonObject(page.metadata).source_file_id;
      const pageSource =
        sourceFileId === args.sourceFile.id
          ? args.sourceFile
          : typeof sourceFileId === "string"
            ? sourceByRequestedId.get(sourceFileId)
            : undefined;
      const sourcePath = pageSource ? sitePublishSourcePath(pageSource) : undefined;
      return {
        slug: page.slug,
        path: page.path,
        folderIndex: isFolderIndexSitePage(page.path, sourcePath),
        ...(sourcePath !== undefined ? { sourcePath } : {}),
        title: page.title,
        sourceRunId: page.source_run_id,
        sourcePhase: page.source_phase,
        sourceStoragePath: resolvePageSourceStoragePath({
          pagePath: page.path,
          sourceFileId: typeof sourceFileId === "string" ? sourceFileId : null,
          htmlStoragePath: page.html_storage_path,
          rootStoragePath: args.sourceFile.storage_path,
          liveStorageByFileId,
        }),
        status: page.status,
      };
    }),
    context: args.context,
  });
  return { pages, sourceByRequestedId };
}

/**
 * A site with a custom domain is published by its owner, never by a turn. The
 * owner's Publish button shows only while the site is newer than its last
 * publish, and a turn's file edits touch no site row — so a skipped publish
 * leaves that mark itself. Without it the button stayed hidden after every edit.
 */
const MARK_SITE_CHANGED_SINCE_PUBLISH_SQL = `UPDATE sites
    SET updated_at = NOW()
  WHERE id = $1`;

export async function autoPublishStudioSite(args: AutoPublishStudioSiteArgs): Promise<AutoPublishStudioSiteResult> {
  const siteRes = await args.pool.query<SiteRow>(
    `SELECT id, slug, root_file_id, homepage_path, publish_root, active_publish_id
       FROM sites
      WHERE id = $1
        AND project_id = $2
        AND status <> 'archived'`,
    [args.siteId, args.projectId],
  );
  const site = siteRes.rows[0];
  if (!site) return { status: "skipped_missing_site" };
  const expectedActivePublishId = site.active_publish_id;

  const customDomainRes = await args.pool.query<{ count: number | string }>(
    `SELECT COUNT(*) AS count
       FROM site_domains
      WHERE site_id = $1
        AND kind = 'custom'
        AND status <> 'disabled'`,
    [args.siteId],
  );
  if (Number(customDomainRes.rows[0]?.count ?? 0) > 0) {
    await args.pool.query(MARK_SITE_CHANGED_SINCE_PUBLISH_SQL, [args.siteId]);
    return { status: "skipped_custom_domain" };
  }

  // Generated-artifact auto-publish remains strict. An explicit site publish
  // may instead carry the shared resolver's already validated configured
  // homepage, including the narrowly bound migration-era snapshot mode.
  const selectedPublishRoot = site.publish_root
    ? await listSitePublishRootFiles(args.pool, args.projectId, site.publish_root)
    : null;
  if (!selectedPublishRoot && !args.sourceFileId) {
    throw new Error("auto-publish source artifact is required when publish_root is unset");
  }
  if (
    !selectedPublishRoot &&
    args.configuredHomepageSource &&
    args.configuredHomepageSource.file.id !== args.sourceFileId
  ) {
    throw new Error("configured homepage source does not match the requested publish source");
  }
  const sourceFile =
    selectedPublishRoot?.homepage ??
    (args.configuredHomepageSource
      ? args.configuredHomepageSource.file
      : (
          await args.pool.query<SourceFileRow>(
            `SELECT id, name, storage_path, size_bytes, source_run_id, metadata
             FROM project_files
            WHERE id = $1
              AND project_id = $2
              AND deleted_at IS NULL
              AND upload_status = 'active'`,
            [args.sourceFileId, args.projectId],
          )
        ).rows[0]);
  if (!sourceFile?.storage_path) throw new Error("auto-publish source artifact has no storage path");

  const pageRes = await args.pool.query<SitePageRow>(
    `SELECT slug, path, title, source_run_id, source_phase, html_storage_path, status, metadata
       FROM site_pages
      WHERE site_id = $1
        AND status <> 'archived'
      ORDER BY sort_order ASC, path ASC`,
    [args.siteId],
  );

  const publishId = randomUUID();
  const storagePrefix = `teams/${args.teamId}/projects/${args.projectId}/sites/${args.siteId}/publishes/${publishId}`;
  await args.pool.query(
    `INSERT INTO site_publishes (
       id, site_id, source_kind, source_run_id, source_artifact_file_id, source_phase,
       status, storage_prefix, created_by
     )
     VALUES ($1, $2, 'project_file', $3, $4, $5, 'publishing', $6, $7)`,
    [
      publishId,
      args.siteId,
      sourceFile.source_run_id,
      sourceFile.id,
      typeof toJsonObject(sourceFile.metadata).artifactPhase === "string"
        ? (toJsonObject(sourceFile.metadata).artifactPhase as string)
        : null,
      storagePrefix,
      args.userId,
    ],
  );

  try {
    const storage = args.storage ?? getStorageDriver();
    const missingAssets = new Set<string>();
    const publishContext = {
      teamId: args.teamId,
      projectId: args.projectId,
      siteId: args.siteId,
      publishId,
      homepagePath: site.homepage_path || "/",
      liveFiles: await loadLiveSitePublishFiles(args.pool, expectedActivePublishId),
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
      pool: args.pool,
      projectId: args.projectId,
      storage,
      sourceFile,
      configuredPages: pageRes.rows,
      context: publishContext,
      skipUnavailableSources: materializedRoot !== null,
      fallbackToSourceWhenEmpty: materializedRoot === null,
    });
    const configuredPageSourceByRequestedId = configuredPageMaterialization.sourceByRequestedId;
    const assetSourceById = new Map<string, SourceFileRow>([[sourceFile.id, sourceFile]]);
    for (const [requestedId, assetSource] of configuredPageSourceByRequestedId) {
      assetSourceById.set(requestedId, assetSource);
    }
    const assetSources = [
      { ...sourceFile, publicPagePath: site.homepage_path || "/" },
      ...pageRes.rows.flatMap((page) => {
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
        sourceFile,
        pages: publishPages,
        configuredAssets: await listStorageBackedPublishAssetsForSources(
          args.pool,
          args.projectId,
          assetSources,
          storage,
          {
            workspaceFilesProjected: args.workspaceFilesProjected,
            ...(args.configuredHomepageSource?.mode === "configured_snapshot"
              ? {
                  prevalidatedSourceById: new Map([[sourceFile.id, sourceFile as SitePublishSourceFileRow]]),
                }
              : {}),
            onWarning: (warning) => {
              if (warning.code === MISSING_SITE_ASSETS_ERROR_CODE) {
                for (const path of warning.missing_assets) missingAssets.add(path);
              }
            },
          },
        ),
        context: publishContext,
      }));

    const client = await args.pool.connect();
    let supersededByNewerPublish = false;
    let skippedForCustomDomain = false;
    try {
      await client.query("BEGIN");
      const previous = await client.query<{ active_publish_id: string | null; has_custom_domain: boolean }>(
        `SELECT sites.active_publish_id,
                EXISTS (
                  SELECT 1
                    FROM site_domains
                   WHERE site_id = sites.id
                     AND kind = 'custom'
                     AND status <> 'disabled'
                ) AS has_custom_domain
           FROM sites
          WHERE id = $1
            AND project_id = $2
          FOR UPDATE`,
        [args.siteId, args.projectId],
      );
      const lockedSite = previous.rows[0];
      const previousId = lockedSite?.active_publish_id;
      if (lockedSite?.has_custom_domain) {
        skippedForCustomDomain = true;
        await client.query(
          `UPDATE site_publishes
              SET status = 'superseded',
                  error = 'publish skipped because custom domain became active'
            WHERE id = $1`,
          [publishId],
        );
        await client.query(MARK_SITE_CHANGED_SINCE_PUBLISH_SQL, [args.siteId]);
      } else if (previousId !== expectedActivePublishId) {
        supersededByNewerPublish = true;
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
              args.siteId,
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
          siteId: args.siteId,
          projectId: args.projectId,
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
            WHERE id = $3
              AND project_id = $4`,
          [publishId, sourceFile.id, args.siteId, args.projectId],
        );
        await client.query(
          `INSERT INTO site_publish_jobs (publish_id, status, attempts)
           VALUES ($1, 'completed', 1)`,
          [publishId],
        );
      }
      await client.query("COMMIT");
      if (skippedForCustomDomain) return { status: "skipped_custom_domain" };
      const publication = {
        publishId,
        siteId: site.id,
        ...(missingAssets.size > 0 ? { warnings: [missingSiteAssetsWarning([...missingAssets])] } : {}),
      };
      if (supersededByNewerPublish) return { status: "superseded", ...publication };
      return {
        status: "published",
        ...publication,
        url: siteRootUrl(site.slug),
      };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    await args.pool.query(`UPDATE site_publishes SET status = 'failed', error = $2 WHERE id = $1`, [
      publishId,
      err instanceof Error ? err.message : String(err),
    ]);
    await args.pool.query(
      `UPDATE sites
          SET status = CASE WHEN active_publish_id IS NULL THEN 'publish_failed' ELSE status END
        WHERE id = $1`,
      [args.siteId],
    );
    throw err;
  }
}

/**
 * Resolve the publish assets for a storage-backed HTML source by parsing the
 * page's own relative references (`images/hero.png`, `assets/app.css`, …) and
 * matching each to the project file that backs it.
 *
 * The canonical project-root path lives in `metadata.source_path`; legacy rows
 * may still carry that path in `project_files.name`. This is decoupled from the
 * writing session/task/checkpoint: a page commonly references images regenerated
 * in a later quality/revision session, and those must still publish. The page's
 * own references — not metadata grouping — are the source of truth for what ships.
 */
export async function listStorageBackedPublishAssets(
  pool: PgPool,
  projectId: string,
  sourceFile: { id: string; name?: string; metadata: unknown; storage_path?: string | null },
  storage: StorageDriver,
  options: {
    refreshed?: boolean;
    syncWorkspace?: WorkspaceSync;
    publicPagePath?: string;
    /** The folder the site is served from (`siteRootDirOf`); `""` or absent is the project root. */
    siteRootDir?: string;
    onWarning?: (warning: SitePublishWarning) => void;
  } = {},
): Promise<SitePublishConfiguredAsset[]> {
  if (!sourceFile.storage_path) return [];
  const html = await readStorageText(storage, sourceFile.storage_path);
  if (!html) return [];
  const sourcePath = sitePublishSourcePath(sourceFile);
  const sourceDir = sourcePath ? dirname(sourcePath) : ".";
  const siteRootDir = options.siteRootDir ?? "";
  // Published pages own their site root, so `/assets/hero.png` is a local
  // project asset request, not an external absolute URL. Other extractor
  // consumers keep the safer default and must opt in independently.
  const refs = extractLocalAssetRefs(html, { sourcePath, includeRootAbsolute: true });
  if (refs.length === 0) return [];

  // Map project-root file name -> the public path the browser will request.
  const pendingByKey = new Map<string, PendingAssetRef>();
  const processedKeys = new Set<string>();
  const resolvedPublicPaths = new Set<string>();
  const missingCandidatesByPublicPath = new Map<string, Set<string>>();
  const assetsByPublicPath = new Map<string, SitePublishConfiguredAsset>();

  const enqueue = (name: string, publicName: string): void => {
    const publicPath = publicAssetPathFromProjectName(publicName);
    if (!publicPath) return;
    if (resolvedPublicPaths.has(publicPath)) return;
    const key = `${name}\0${publicPath}`;
    if (processedKeys.has(key) || pendingByKey.has(key)) return;
    pendingByKey.set(key, { name, publicPath });
  };

  const publicPageDir = sitePagePublicDir(options.publicPagePath ?? "/", sourcePath);
  for (const ref of refs) {
    const publicName = resolvePublicAssetName(publicPageDir, ref);
    enqueue(resolveProjectAssetName(sourceDir, ref, siteRootDir), publicName);
  }

  // One mandatory freshness refresh, before any resolution: a stale stylesheet
  // must not be what publishes, and `autoPublishStudioSite` asserts this
  // ordering. Because it re-syncs bytes, it can also legitimately replace a
  // stale private ref with an output-owned one — which is why it runs *before*
  // classification, not after.
  if (
    !options.refreshed &&
    (await refreshProjectFilesFromSourceWorkspace(pool, projectId, sourceFile, storage, options.syncWorkspace))
  ) {
    return listStorageBackedPublishAssets(pool, projectId, sourceFile, storage, { ...options, refreshed: true });
  }

  while (pendingByKey.size > 0) {
    const batch = [...pendingByKey.values()];
    pendingByKey.clear();

    const rows = await loadProjectAssetFiles(
      pool,
      projectId,
      sourceFile.id,
      batch.map((item) => item.name),
    );
    const { indexed: rowByName, ambiguous } = indexSiteAssetRows(rows);
    if (ambiguous.size > 0) await settleSiteAssetPathTies(pool, projectId, ambiguous, rowByName);

    for (const item of batch) {
      processedKeys.add(`${item.name}\0${item.publicPath}`);
      const resolved = rowByName.get(item.name);
      const storagePath = resolved?.row.storage_path;
      if (!resolved || !storagePath) {
        const candidates = missingCandidatesByPublicPath.get(item.publicPath) ?? new Set<string>();
        candidates.add(item.name);
        missingCandidatesByPublicPath.set(item.publicPath, candidates);
        continue;
      }
      const row = resolved.row;
      resolvedPublicPaths.add(item.publicPath);
      const metadata = toJsonObject(row.metadata);
      assetsByPublicPath.set(item.publicPath, {
        path: item.publicPath,
        sourcePath: resolved.sourcePath,
        sourceRunId: row.source_run_id,
        sourcePhase: typeof metadata.artifactPhase === "string" ? metadata.artifactPhase : null,
        sourceStoragePath: storagePath,
        contentType: row.mime_type,
        sizeBytes: row.size_bytes,
      });

      if (isCssAsset(row)) {
        const css = await readStorageText(storage, storagePath);
        if (!css) continue;
        const projectDir = dirname(resolved.sourcePath);
        for (const cssRef of extractLocalCssAssetRefs(css, {
          sourcePath: resolved.sourcePath,
          includeRootAbsolute: true,
        })) {
          const publicName = resolvePublicAssetName(dirname(item.publicPath), cssRef);
          enqueue(resolveProjectAssetName(projectDir, cssRef, siteRootDir), publicName);
        }
      }
    }
  }

  const missing = new Set<string>();
  for (const [publicPath, candidates] of missingCandidatesByPublicPath) {
    if (resolvedPublicPaths.has(publicPath)) continue;
    for (const candidate of candidates) missing.add(candidate);
  }
  if (missing.size > 0) options.onWarning?.(missingSiteAssetsWarning([...missing]));

  return [...assetsByPublicPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Resolve the union of assets referenced by every HTML page in one site.
 *
 * A configured page can live in a different project directory from the site
 * root, so each source keeps its own relative-path resolution. The project
 * workspace is shared, however, and is refreshed at most once before any page
 * is inspected. Public paths must identify one immutable storage object across
 * the whole site; conflicting claims fail closed instead of depending on page
 * order.
 */
export async function listStorageBackedPublishAssetsForSources(
  pool: PgPool,
  projectId: string,
  sourceFiles: Array<{
    id: string;
    name?: string;
    metadata: unknown;
    storage_path?: string | null;
    publicPagePath?: string;
  }>,
  storage: StorageDriver,
  options: {
    syncWorkspace?: WorkspaceSync;
    workspaceFilesProjected?: boolean;
    prevalidatedSourceById?: Map<string, SitePublishSourceFileRow>;
    onWarning?: (warning: SitePublishWarning) => void;
  } = {},
): Promise<SitePublishConfiguredAsset[]> {
  const sourceMappings = [
    ...new Map(
      sourceFiles.map((sourceFile) => [`${sourceFile.id}\0${sourceFile.publicPagePath ?? "/"}`, sourceFile]),
    ).values(),
  ];
  const uniqueSources = [...new Map(sourceMappings.map((sourceFile) => [sourceFile.id, sourceFile])).values()];
  const prevalidatedSourceById = options.prevalidatedSourceById ?? new Map<string, SitePublishSourceFileRow>();

  if (!options.workspaceFilesProjected) {
    for (const sourceFile of uniqueSources) {
      if (prevalidatedSourceById.has(sourceFile.id)) continue;
      if (await refreshProjectFilesFromSourceWorkspace(pool, projectId, sourceFile, storage, options.syncWorkspace))
        break;
    }
  }
  const unresolvedSourceIds = uniqueSources
    .map((sourceFile) => sourceFile.id)
    .filter((sourceFileId) => !prevalidatedSourceById.has(sourceFileId));
  const currentSourceByRequestedId = await resolveSitePublishSourceFiles(pool, projectId, unresolvedSourceIds);
  for (const [sourceFileId, sourceFile] of prevalidatedSourceById) {
    currentSourceByRequestedId.set(sourceFileId, sourceFile);
  }
  // Every page of the site shares one root, so `/assets/x` names the same file
  // from the homepage and from any other page.
  const siteRootDir = siteRootDirOf(
    sourceMappings.flatMap((sourceMapping) => {
      const sourceFile = currentSourceByRequestedId.get(sourceMapping.id);
      const sourcePath = sourceFile ? sitePublishSourcePath(sourceFile) : undefined;
      return sourcePath ? [sourcePath] : [];
    }),
  );

  const assetsByPublicPath = new Map<string, SitePublishConfiguredAsset>();
  // Every project file claiming a public path that a file with different bytes claims too.
  const ambiguousPublicPaths = new Map<string, Set<string>>();
  for (const sourceMapping of sourceMappings) {
    const sourceFile = currentSourceByRequestedId.get(sourceMapping.id);
    if (!sourceFile) continue;
    const assets = await listStorageBackedPublishAssets(pool, projectId, sourceFile, storage, {
      refreshed: true,
      publicPagePath: sourceMapping.publicPagePath,
      siteRootDir,
      onWarning: options.onWarning,
    });
    for (const asset of assets) {
      const existing = assetsByPublicPath.get(asset.path);
      if (!existing) {
        assetsByPublicPath.set(asset.path, asset);
        continue;
      }
      if (existing.sourceStoragePath === asset.sourceStoragePath) continue;
      const claimants = ambiguousPublicPaths.get(asset.path) ?? new Set([describeSiteAsset(existing)]);
      ambiguousPublicPaths.set(asset.path, claimants.add(describeSiteAsset(asset)));
    }
  }

  if (ambiguousPublicPaths.size > 0) {
    throw new AmbiguousSitePublishAssetsError(
      [...ambiguousPublicPaths].map(([path, claimants]) => ({ path, claimants: [...claimants] })),
    );
  }
  return [...assetsByPublicPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function describeSiteAsset(asset: SitePublishConfiguredAsset): string {
  return asset.sourcePath ?? "a file with no project path";
}

/**
 * Settle rows that claim one saved path with different bytes, by where Files
 * really keeps each one (`resolveProjectFilePathEntries`). The lookup matches
 * the `source_path` stamp, so a flat twin or a row moved elsewhere can still
 * claim the path. `latestFolderChainClaim` picks the one live folder-chain row
 * at the path only when it holds the latest write; anything else refuses the
 * publish, naming every claimant by its real path.
 */
async function settleSiteAssetPathTies(
  pool: PgPool,
  projectId: string,
  ambiguous: ReadonlyMap<string, readonly SiteAssetFileRow[]>,
  indexed: Map<string, ResolvedSiteAssetFile>,
): Promise<void> {
  const livePaths = await resolveProjectFilePathEntries(pool, projectId, [...ambiguous.values()].flat());
  const conflicts: SitePublishAddressConflict[] = [];
  for (const [sourcePath, rows] of ambiguous) {
    const winner = latestFolderChainClaim(rows, {
      inFolderChainAtPath: (row) => {
        const entry = livePaths.get(row.id);
        return entry?.source === "folder_chain" && entry.path === sourcePath;
      },
      writtenAtUs: (row) => contentWrittenAtUs(row.current_version_written_us),
    });
    if (winner) {
      indexed.set(sourcePath, { row: winner, sourcePath });
      continue;
    }
    conflicts.push({ path: sourcePath, claimants: rows.map((row) => livePaths.get(row.id)?.path ?? row.name) });
  }
  if (conflicts.length > 0) throw new AmbiguousSitePublishAssetsError(conflicts);
}

/** Index rows by the project path they claim; a path claimed by different bytes comes back with all its rows. */
function indexSiteAssetRows(rows: SiteAssetFileRow[]): {
  indexed: Map<string, ResolvedSiteAssetFile>;
  ambiguous: Map<string, SiteAssetFileRow[]>;
} {
  const grouped = new Map<string, Array<ResolvedSiteAssetFile & { canonical: boolean }>>();

  for (const row of rows) {
    const metadataSourcePath = toJsonObject(row.metadata).source_path;
    const canonicalSourcePath =
      typeof row.source_path === "string" && row.source_path.length > 0
        ? row.source_path
        : typeof metadataSourcePath === "string" && metadataSourcePath.length > 0
          ? metadataSourcePath
          : null;
    const sourcePath = canonicalSourcePath ?? row.name;
    const candidates = grouped.get(sourcePath) ?? [];
    candidates.push({ row, sourcePath, canonical: canonicalSourcePath !== null });
    grouped.set(sourcePath, candidates);
  }

  const indexed = new Map<string, ResolvedSiteAssetFile>();
  const ambiguous = new Map<string, SiteAssetFileRow[]>();
  for (const [sourcePath, candidates] of grouped) {
    const canonical = candidates.filter((candidate) => candidate.canonical);
    const preferred = canonical.length > 0 ? canonical : candidates;
    const storagePaths = new Set(preferred.map((candidate) => candidate.row.storage_path));
    if (storagePaths.size > 1) {
      ambiguous.set(
        sourcePath,
        preferred.map((candidate) => candidate.row),
      );
      continue;
    }
    const selected = preferred[0];
    if (selected) indexed.set(sourcePath, selected);
  }
  return { indexed, ambiguous };
}

/**
 * Re-sync the page's source workspace into `project_files` so resolution reads
 * current bytes.
 *
 * Named for what it does. The old name — `repairProjectFilesFromSourceWorkspace`
 * — read as a recovery step, and that reading is what let a "repair" run as a
 * retry after resolution failed. It is neither: it is a freshness pass that must
 * happen once, before resolution, so a stale stylesheet is not what gets
 * published. Treating the same freshness pass as recovery for a failed lookup
 * was always wasted work.
 *
 * Returns true when the sync actually ran, so the caller can resolve again
 * against the refreshed rows.
 *
 * A project on its Drive skips it: the session's host copy is stale there
 * (Drive turns never pull it), so syncing it would write old bytes over the
 * Files mirror. That mirror is already current: every Drive turn end and every
 * Files write refreshes it.
 */
async function refreshProjectFilesFromSourceWorkspace(
  pool: PgPool,
  projectId: string,
  sourceFile: { metadata: unknown },
  storage: StorageDriver,
  syncWorkspace?: WorkspaceSync,
): Promise<boolean> {
  const metadata = toJsonObject(sourceFile.metadata);
  const taskId = typeof metadata.task_id === "string" ? metadata.task_id : null;
  const sessionId = typeof metadata.session_id === "string" ? metadata.session_id : null;
  if (!taskId || !sessionId) return false;

  const session = await pool.query<{ cwd_path: string }>(
    `SELECT cwd_path
       FROM agent_sessions
      WHERE id = $1
        AND task_id = $2
      LIMIT 1`,
    [sessionId, taskId],
  );
  const cwdPath = session.rows[0]?.cwd_path;
  if (!cwdPath) return false;
  if (isClaimedProjectWorkspace(projectId, cwdPath) && (await isProjectFilesWriteOnDrive(projectId))) return false;

  const sync = syncWorkspace ?? (await import("@/agent/workspace-sync.ts")).syncWorkspaceToProjectFiles;
  await sync(pool, {
    taskId,
    sessionId,
    cwdPath,
    sourceKind: "agent_write",
    storage,
    autoPublishSites: false,
  });
  return true;
}

async function loadProjectAssetFiles(
  pool: PgPool,
  projectId: string,
  sourceFileId: string,
  names: string[],
): Promise<SiteAssetFileRow[]> {
  if (names.length === 0) return [];
  const res = await pool.query<SiteAssetFileRow>(
    `SELECT name, mime_type, storage_path, size_bytes, source_run_id, metadata,
            metadata ->> 'source_path' AS source_path, id, parent_folder_id,
            ${currentVersionWrittenUsSql("project_files")} AS current_version_written_us
       FROM project_files
      WHERE project_id = $1
        AND id <> $2
        AND deleted_at IS NULL
        AND upload_status = 'active'
        AND storage_path IS NOT NULL
        AND lower(name) NOT LIKE '%.html'
        AND (
          metadata ->> 'source_path' = ANY($3::text[])
          OR (NOT (metadata ? 'source_path') AND name = ANY($3::text[]))
        )
      ORDER BY name ASC`,
    [projectId, sourceFileId, names],
  );
  return res.rows;
}

function isCssAsset(row: Pick<SiteAssetFileRow, "name" | "mime_type">): boolean {
  return row.mime_type === "text/css" || row.mime_type === "text/css; charset=utf-8" || row.name.endsWith(".css");
}

/**
 * Join the page directory with a page-relative ref to get the project-root file
 * name.
 *
 * MIRROR: `ui/src/lib/project-html-asset-ref.ts` `resolveProjectFileForHtmlRef`
 * applies this same URL→path rule on the client so a preview resolves an asset
 * to the same project file this publish path does. Change one, change both —
 * `ui/src/lib/__tests__/project-html-asset-ref.parity.test.ts` runs a shared
 * ref corpus through both sides and fails when they drift.
 *
 * A root-level page (`sourceDir === "."`) still normalizes: skipping it left a
 * `..` inside the ref (`images/../logo.png`) in the name this queries by, which
 * no stored `source_path` can ever match, so a legitimately-present asset
 * reported as missing and failed the publish.
 */
function resolveProjectAssetName(sourceDir: string, ref: string, siteRootDir: string): string {
  // A leading slash is site-root-relative: it names a file under the folder the
  // site is served from, never under a nested page's or stylesheet's own folder, so
  // `/assets/x` cannot become `slides/assets/x` (or the impossible `/assets/x`).
  if (ref.startsWith("/")) return siteRootRelativeRefPath(ref, siteRootDir);
  if (!sourceDir || sourceDir === ".") return normalize(ref);
  return normalize(`${sourceDir}/${ref}`);
}

/** A site page's project path as its own refs resolve: the `source_path` stamp, else the name. */
export function sitePublishSourcePath(file: { name?: string; metadata: unknown }): string | undefined {
  const sourcePath = toJsonObject(file.metadata).source_path;
  return typeof sourcePath === "string" ? sourcePath : file.name;
}

/** Resolve a ref exactly as the browser will from the public folder of the page or stylesheet holding it. */
function resolvePublicAssetName(publicDir: string, ref: string): string {
  if (ref.startsWith("/")) return normalize(ref).replace(/^\/+/, "");
  return normalize(`${publicDir}/${ref}`).replace(/^\/+/, "");
}

async function readStorageText(storage: StorageDriver, key: string): Promise<string> {
  return new Response(await storage.getStream(key)).text();
}

function publicAssetPathFromProjectName(name: string): string | null {
  if (!name || name.endsWith(".html") || name.includes("\0") || name.includes("\\")) return null;
  const parts = name.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  return `/${parts.join("/")}`;
}

export async function autoPublishGeneratedArtifactSite(
  args: AutoPublishGeneratedArtifactSiteArgs,
): Promise<AutoPublishGeneratedArtifactSiteResult> {
  const sourceRes = await args.pool.query<SourceFileRow>(
    `SELECT id, name, mime_type, storage_path, size_bytes, source_run_id, metadata, parent_folder_id
       FROM project_files
      WHERE id = $1
        AND project_id = $2
        AND kind = 'generated_artifact'
        AND deleted_at IS NULL
        AND upload_status = 'active'`,
    [args.sourceFileId, args.projectId],
  );
  const sourceFile = sourceRes.rows[0];
  if (!sourceFile?.storage_path) return { status: "skipped_missing_source" };
  const fileName = sourceFile.name ?? "";
  if (sourceFile.mime_type !== "text/html" && !fileName.toLowerCase().endsWith(".html")) {
    return { status: "skipped_non_html" };
  }

  const rootSourceFile = await selectGeneratedSiteRootSourceFile(args.pool, args.projectId, sourceFile);

  const existingFreeSiteId = await findProjectFreeSubdomainSiteId(args.pool, args.projectId);
  const existingSourceSite = await args.pool.query<{ id: string; slug: string }>(
    `SELECT id, slug
       FROM sites
      WHERE project_id = $1
        AND root_file_id = $2
        AND status <> 'archived'
      ORDER BY updated_at DESC, id DESC
      LIMIT 1`,
    [args.projectId, rootSourceFile.id],
  );
  const sourceSite = existingSourceSite.rows[0];
  const siteId =
    existingFreeSiteId ??
    sourceSite?.id ??
    (await createGeneratedArtifactSite(args.pool, {
      projectId: args.projectId,
      sourceFile: rootSourceFile,
      userId: args.userId,
    }));
  if (!existingFreeSiteId && sourceSite) {
    await ensureProjectFreeSubdomainForSite(args.pool, {
      projectId: args.projectId,
      siteId: sourceSite.id,
      slug: sourceSite.slug,
    });
  }

  return autoPublishStudioSite({
    pool: args.pool,
    teamId: args.teamId,
    projectId: args.projectId,
    siteId,
    sourceFileId: rootSourceFile.id,
    userId: args.userId,
    storage: args.storage,
  });
}

/**
 * Select a generated site's root from its canonical project-relative identity,
 * never from the arrival order of generated-artifact writes.
 */
async function selectGeneratedSiteRootSourceFile(
  pool: PgPool,
  projectId: string,
  fallback: SourceFileRow,
): Promise<SourceFileRow> {
  const candidatesRes = await pool.query<SourceFileRow>(
    `SELECT id, name, mime_type, storage_path, size_bytes, source_run_id, metadata, parent_folder_id
       FROM project_files
      WHERE project_id = $1
        AND kind = 'generated_artifact'
        AND deleted_at IS NULL
        AND upload_status = 'active'
        AND storage_path IS NOT NULL
        AND (lower(name) LIKE '%.html' OR lower(metadata ->> 'source_path') LIKE '%.html')`,
    [projectId],
  );

  const paths = await resolveProjectFilePathEntries(
    pool,
    projectId,
    candidatesRes.rows.map((file) => ({
      id: file.id,
      name: file.name ?? "",
      parent_folder_id: file.parent_folder_id ?? null,
      metadata: file.metadata,
    })),
  );
  const candidates = candidatesRes.rows
    .map((file) => ({ file, entry: paths.get(file.id) }))
    .filter(
      (
        candidate,
      ): candidate is {
        file: SourceFileRow;
        entry: { path: string; source: "folder_chain" | "source_path" | "name" };
      } => candidate.entry !== undefined,
    )
    .map(({ file, entry }) => ({ file, path: entry.path, source: entry.source }))
    .filter((candidate) => basename(candidate.path).toLowerCase() === "index.html");
  if (candidates.length === 0) return fallback;

  candidates.sort((left, right) => {
    const leftIsTopLevel = left.path.toLowerCase() === "index.html";
    const rightIsTopLevel = right.path.toLowerCase() === "index.html";
    if (leftIsTopLevel !== rightIsTopLevel) return leftIsTopLevel ? -1 : 1;

    const depthDifference = projectRelativePathDepth(left.path) - projectRelativePathDepth(right.path);
    if (depthDifference !== 0) return depthDifference;
    if (left.path !== right.path) return left.path < right.path ? -1 : 1;
    if (left.source !== right.source)
      return left.source === "folder_chain"
        ? -1
        : right.source === "folder_chain"
          ? 1
          : left.source < right.source
            ? -1
            : 1;
    return left.file.id < right.file.id ? -1 : left.file.id > right.file.id ? 1 : 0;
  });
  return candidates[0]!.file;
}

function projectRelativePathDepth(path: string): number {
  return path.split("/").length - 1;
}

async function ensureProjectFreeSubdomainForSite(
  pool: PgPool,
  args: { projectId: string; siteId: string; slug: string },
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockProjectFreeSubdomain(client, args.projectId);
    await insertProjectFreeSubdomainIfMissing(client, {
      projectId: args.projectId,
      siteId: args.siteId,
      hostname: hostnameFromSiteSlug(args.slug),
    });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function createGeneratedArtifactSite(
  pool: PgPool,
  args: { projectId: string; sourceFile: SourceFileRow; userId: string | null },
): Promise<string> {
  const siteId = randomUUID();
  const slug = await nextAvailableSlug(pool, args.sourceFile.name ?? "site");
  const hostname = hostnameFromSiteSlug(slug);
  const metadata = toJsonObject(args.sourceFile.metadata);
  const sourcePhase = typeof metadata.artifactPhase === "string" ? metadata.artifactPhase : null;
  const siteName = titleFromFileName(args.sourceFile.name ?? "Generated site");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockProjectFreeSubdomain(client, args.projectId);
    // Every first-site writer uses this existing project-scoped advisory lock.
    // Recheck after acquiring it so a waiter adopts the winner rather than
    // creating an orphan site when the free subdomain is already assigned.
    const existingSiteId = await findProjectFreeSubdomainSiteId(client, args.projectId);
    if (existingSiteId) {
      await client.query("COMMIT");
      return existingSiteId;
    }
    await client.query(
      `INSERT INTO sites (id, project_id, root_file_id, name, slug, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [siteId, args.projectId, args.sourceFile.id, siteName, slug, args.userId],
    );
    const insertedDomain = await insertProjectFreeSubdomainIfMissing(client, {
      projectId: args.projectId,
      siteId,
      hostname,
    });
    if (!insertedDomain) {
      await client.query("ROLLBACK");
      const winnerSiteId = await findProjectFreeSubdomainSiteId(pool, args.projectId);
      if (winnerSiteId) return winnerSiteId;
      throw new Error("free Studio subdomain was not created for generated site");
    }
    await client.query(
      `INSERT INTO site_pages (site_id, slug, path, title, source_run_id, source_phase, html_storage_path, sort_order)
       VALUES ($1, 'index', '/', 'Home', $2, $3, $4, 0)`,
      [siteId, args.sourceFile.source_run_id, sourcePhase, args.sourceFile.storage_path],
    );
    await client.query("COMMIT");
    return siteId;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Create the existing free-subdomain site shape without publishing it. */
export async function createGeneratedArtifactSiteForAgent(
  pool: PgPool,
  args: { projectId: string; sourceFile: SourceFileRow; userId: string | null },
): Promise<string> {
  return createGeneratedArtifactSite(pool, args);
}

/** Hostname-unique site slug from a human name (shared with site-app-domain.ts). */
export async function nextAvailableSlug(pool: PgPool, fileName: string): Promise<string> {
  const base = slugifySiteName(titleFromFileName(fileName));
  for (let i = 0; i < 50; i++) {
    const suffix = i === 0 ? "" : `-${i + 1}`;
    const candidate = `${base.slice(0, Math.max(3, 48 - suffix.length)).replace(/-$/g, "")}${suffix}`;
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
  return `${base.slice(0, 39)}-${randomUUID().slice(0, 8)}`;
}

function titleFromFileName(fileName: string): string {
  const name = basename(fileName)
    .replace(/\.html$/i, "")
    .trim();
  if (!name || name.toLowerCase() === "index") return "Generated site";
  const title = name
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
  // A site slug needs at least three characters; a page named `a.html` has one.
  return title.replace(/[^a-z0-9]/gi, "").length < 3 ? `${title} Site` : title;
}
