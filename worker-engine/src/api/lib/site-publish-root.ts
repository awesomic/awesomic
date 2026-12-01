import type { PgPool } from "@/db/pool.ts";
import { FOLDER_PATHS_CTE, RESOLVED_PATH_SQL } from "@/project-files/project-file-path.ts";
import { NotFoundError } from "@/shared/errors.ts";
import type { StorageDriver } from "@/storage/index.ts";
import {
  assertSiteConfigPagesPublished,
  assertSiteConfigSize,
  parseSiteConfigFile,
  SITE_CONFIG_FILE,
  SITE_CONFIG_MAX_BYTES,
  type SiteConfig,
} from "./site-config.ts";
import { AmbiguousSitePublishAssetsError, type SitePublishAddressConflict } from "./site-publish-errors.ts";
import {
  materializeSitePublishAssets,
  pageSlugFromPublicPath,
  type SitePublishAssetSnapshot,
  type SitePublishConfiguredAsset,
  type SitePublishContext,
  type SitePublishPageSnapshot,
  type SitePublishSourceFile,
} from "./site-publish-pages.ts";
import {
  contentWrittenAtUs,
  currentVersionWrittenUsSql,
  latestFolderChainClaim,
  normalizeSitePublishRelativePath,
  sitePublishPageRowPath,
} from "./site-publish-path.ts";

interface PublishRootFileRow extends SitePublishSourceFile {
  name: string;
  mime_type: string | null;
  parent_folder_id: string | null;
  resolved_path: string;
  /** The path came from the live folder chain, not from a `source_path` stamp or a bare name. */
  from_folder_chain: boolean;
  /** When the current version's bytes were written, in epoch microseconds. */
  current_version_written_us: string | null;
}

export interface SitePublishRootFiles {
  homepage: PublishRootFileRow;
  assets: SitePublishConfiguredAsset[];
  /** The folder's top-level `somic.site.json`; it configures the site and is never served. */
  configFile: PublishRootFileRow | null;
}

export interface MaterializedSitePublishRoot {
  sourceFile: PublishRootFileRow;
  pages: SitePublishPageSnapshot[];
  assets: SitePublishAssetSnapshot[];
  /** The parsed `somic.site.json`, or null when the folder has none. */
  siteConfig: SiteConfig | null;
}

const SITE_CONFIG_PUBLIC_PATH = `/${SITE_CONFIG_FILE}`;

/**
 * A folder publish is public, so it skips any hidden path below the root
 * (`.env`, `.git/config`, `assets/.secret/key.txt`). Files inside a
 * top-level `.well-known/` folder stay public: RFC 8615 reserves it for public
 * site metadata such as `security.txt`.
 */
function isHiddenBelowPublishRoot(relativePath: string): boolean {
  const checkedPath = relativePath.startsWith(".well-known/")
    ? relativePath.slice(".well-known/".length)
    : relativePath;
  return checkedPath.split("/").some((segment) => segment.startsWith("."));
}

/** Select every live storage object below one validated project-relative output root that may be public. */
export async function listSitePublishRootFiles(
  pool: Pick<PgPool, "query">,
  projectId: string,
  rawPublishRoot: string,
): Promise<SitePublishRootFiles> {
  const publishRoot = normalizeSitePublishRelativePath(rawPublishRoot, "publish_root");
  const prefix = `${publishRoot}/`;
  const rows = await pool.query<PublishRootFileRow>(
    `${FOLDER_PATHS_CTE}
     SELECT pf.id, pf.name, pf.mime_type, pf.storage_path, pf.size_bytes,
            pf.source_run_id, pf.metadata, pf.parent_folder_id,
            ${RESOLVED_PATH_SQL} AS resolved_path, fp.path IS NOT NULL AS from_folder_chain,
            ${currentVersionWrittenUsSql("pf")} AS current_version_written_us
       FROM project_files pf
       LEFT JOIN folder_paths fp ON fp.id = pf.parent_folder_id
      WHERE pf.project_id = $1
        AND pf.deleted_at IS NULL
        AND pf.upload_status = 'active'
        AND pf.storage_path IS NOT NULL
        AND left(${RESOLVED_PATH_SQL}, length($2) + 1) = $2 || '/'
      ORDER BY resolved_path ASC, pf.id ASC`,
    [projectId, publishRoot],
  );

  const claimsByPublicPath = new Map<string, Array<{ row: PublishRootFileRow; asset: SitePublishConfiguredAsset }>>();
  for (const row of rows.rows) {
    const sourcePath = normalizeSitePublishRelativePath(row.resolved_path, "publish_root file");
    if (!sourcePath.startsWith(prefix) || !row.storage_path) continue;
    const relativePath = normalizeSitePublishRelativePath(sourcePath.slice(prefix.length), "publish_root file");
    if (isHiddenBelowPublishRoot(relativePath)) continue;
    const publicPath = `/${relativePath}`;
    const isDerivedPage = relativePath === "index.html" || relativePath.endsWith("/index.html");
    const metadata = row.metadata && typeof row.metadata === "object" ? (row.metadata as Record<string, unknown>) : {};
    const asset = {
      path: publicPath,
      sourceRunId: row.source_run_id,
      sourcePhase: typeof metadata.artifactPhase === "string" ? metadata.artifactPhase : null,
      sourceStoragePath: row.storage_path,
      contentType: isDerivedPage ? "text/html; charset=utf-8" : row.mime_type,
      sizeBytes: row.size_bytes,
    };
    claimsByPublicPath.set(publicPath, [...(claimsByPublicPath.get(publicPath) ?? []), { row, asset }]);
  }

  // Two rows with different bytes resolve to one path when one answers through
  // a stamp or a bare name (a flat twin). The folder-chain copy wins only while
  // it holds the latest write (`latestFolderChainClaim`); otherwise the path is
  // saved twice and the publish refuses.
  const byPublicPath = new Map<string, { row: PublishRootFileRow; asset: SitePublishConfiguredAsset }>();
  const conflicts: SitePublishAddressConflict[] = [];
  for (const [publicPath, claims] of claimsByPublicPath) {
    const winner =
      new Set(claims.map((claim) => claim.asset.sourceStoragePath)).size === 1
        ? claims[0]
        : latestFolderChainClaim(claims, {
            inFolderChainAtPath: (claim) => claim.row.from_folder_chain === true,
            writtenAtUs: (claim) => contentWrittenAtUs(claim.row.current_version_written_us),
          });
    if (winner) {
      byPublicPath.set(publicPath, winner);
      continue;
    }
    conflicts.push({ path: publicPath, claimants: claims.map(() => `${prefix}${publicPath.slice(1)}`) });
  }
  if (conflicts.length > 0) throw new AmbiguousSitePublishAssetsError(conflicts);
  // The config file is settled like any other address, then configures the site instead of being served.
  const configFile = byPublicPath.get(SITE_CONFIG_PUBLIC_PATH)?.row ?? null;
  byPublicPath.delete(SITE_CONFIG_PUBLIC_PATH);

  const homepage = byPublicPath.get("/index.html")?.row;
  if (!homepage) throw new NotFoundError("publish_root homepage", `${publishRoot}/index.html`);
  return {
    homepage,
    assets: [...byPublicPath.values()].map(({ asset }) => asset).sort((a, b) => a.path.localeCompare(b.path)),
    configFile,
  };
}

/** Copy the root byte-for-byte, derive pages from nested index.html assets, then overlay registered pages by path. */
export async function materializeSitePublishRoot(args: {
  pool: Pick<PgPool, "query">;
  projectId: string;
  publishRoot: string;
  storage: StorageDriver;
  context: SitePublishContext;
}): Promise<MaterializedSitePublishRoot> {
  const selected = await listSitePublishRootFiles(args.pool, args.projectId, args.publishRoot);
  return materializeSelectedSitePublishRoot({ ...args, selected });
}

export async function materializeSelectedSitePublishRoot(args: {
  selected: SitePublishRootFiles;
  publishRoot: string;
  storage: StorageDriver;
  context: SitePublishContext;
}): Promise<MaterializedSitePublishRoot> {
  const selected = args.selected;
  const siteConfig = await readSiteConfigFile(selected, args.storage);
  const snapshots = await materializeSitePublishAssets({
    storage: args.storage,
    sourceFile: { ...selected.homepage, source_run_id: null },
    context: args.context,
    pages: [],
    configuredAssets: selected.assets,
  });
  const homepage = snapshots.find((asset) => asset.path === "/index.html");
  if (!homepage || homepage.sizeBytes < 1) {
    throw new NotFoundError("publish_root homepage", `${args.publishRoot}/index.html`);
  }
  const autoPages = snapshots
    .flatMap((snapshot) => {
      const path = snapshot.path === "/index.html" ? "/" : snapshot.path.replace(/\/index\.html$/, "");
      if (path === snapshot.path) return [];
      const slug = path === "/" ? "index" : pageSlugFromPublicPath(`/${path.split("/").at(-1) ?? ""}`);
      return [
        {
          slug,
          path,
          // Derived from a nested `index.html`: the folder's page, served at `/x/` like its copied assets expect.
          folderIndex: path !== "/",
          sourcePath: `${args.publishRoot}${snapshot.path}`,
          title: titleFromPageSlug(slug),
          sourceRunId: snapshot.sourceRunId,
          sourcePhase: snapshot.sourcePhase,
          sourceStoragePath: snapshot.sourceStoragePath,
          storagePath: snapshot.storagePath,
          contentType: "text/html; charset=utf-8",
          sizeBytes: snapshot.sizeBytes,
          checksumSha256: snapshot.checksumSha256,
        },
      ];
    })
    .sort(compareSitePagePaths);
  const pageAssetPaths = new Set(
    autoPages.map((page) => (page.path === "/" ? "/index.html" : `${page.path}/index.html`)),
  );
  return {
    sourceFile: selected.homepage,
    pages: autoPages,
    assets: snapshots.filter((asset) => !pageAssetPaths.has(asset.path)),
    siteConfig,
  };
}

/** Parse the folder's `somic.site.json` before anything is copied; an invalid file fails the publish. */
async function readSiteConfigFile(selected: SitePublishRootFiles, storage: StorageDriver): Promise<SiteConfig | null> {
  const file = selected.configFile;
  if (!file?.storage_path) return null;
  assertSiteConfigSize(Number(file.size_bytes));
  // Read at most one byte past the cap, so a stale recorded size never lets a huge object through.
  const chunks: Uint8Array[] = [];
  let read = 0;
  const reader = (await storage.getStream(file.storage_path)).getReader();
  while (read <= SITE_CONFIG_MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    read += value.byteLength;
  }
  await reader.cancel().catch(() => undefined);
  assertSiteConfigSize(read);
  const config = parseSiteConfigFile(new TextDecoder().decode(Buffer.concat(chunks)));
  assertSiteConfigPagesPublished(config, new Set(selected.assets.map((asset) => asset.path)));
  return config;
}

/**
 * A registered page replaces the derived page at its path. A record at a folder
 * page's own file address (`/x/index.html` beside the page at `/x`) gives way to
 * that page: the folder page is stored at `/x/index.html` and answers `/x/`,
 * which visitors already got from it, while the record only ever answered the
 * literal `/x/index.html`. Keeping both would fail the publish as ambiguous.
 */
export function mergeConfiguredSitePages(
  autoPages: SitePublishPageSnapshot[],
  registeredPages: SitePublishPageSnapshot[] = [],
): SitePublishPageSnapshot[] {
  if (registeredPages.length === 0) return autoPages;
  const pagesByPath = new Map(autoPages.map((page) => [page.path, page]));
  for (const page of registeredPages) pagesByPath.set(page.path, page);
  const pages = [...pagesByPath.values()];
  const folderPageRows = new Set(pages.filter((page) => page.folderIndex).map(sitePublishPageRowPath));
  return pages.filter((page) => page.folderIndex || !folderPageRows.has(page.path)).sort(compareSitePagePaths);
}

function compareSitePagePaths(a: SitePublishPageSnapshot, b: SitePublishPageSnapshot): number {
  if (a.path === "/" && b.path !== "/") return -1;
  if (b.path === "/" && a.path !== "/") return 1;
  return a.path.localeCompare(b.path);
}

function titleFromPageSlug(slug: string): string {
  if (slug === "index") return "Home";
  return slug
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}
