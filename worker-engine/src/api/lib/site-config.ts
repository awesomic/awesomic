import type { PgPool } from "@/db/pool.ts";
import { WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("site-config");

/**
 * `somic.site.json` — the optional site behaviour file at the top of a
 * published folder (`publish_root`). It is parsed once, when the folder
 * publishes; the parsed value is stored on the publish row and the public
 * server only reads that stored value. The file itself is never served.
 */
export const SITE_CONFIG_FILE = "somic.site.json";
export const SITE_CONFIG_INVALID_CODE = "SITE_CONFIG_INVALID";
/** A config file is a few lines; anything bigger is not one. */
export const SITE_CONFIG_MAX_BYTES = 16 * 1024;

/**
 * `redirect` (the default) sends `/about` to `/about/` when the page is
 * `about/index.html`, so the page's relative links keep resolving inside its
 * folder. `serve` answers `/about` with the page directly; the site's links
 * must then be root-relative (`/about/photo.png`).
 */
export const SITE_FOLDER_INDEX_MODES = ["redirect", "serve"] as const;
export type SiteFolderIndexMode = (typeof SITE_FOLDER_INDEX_MODES)[number];

/** The file's keys, exactly as written in `somic.site.json` and stored in `site_publishes.site_config`. */
export interface SiteConfig {
  /** Site path of the page served with status 404 for any path the site does not have. */
  not_found_page?: string;
  /** Site path of the page served with status 200 for a missing path without a file extension. */
  spa_fallback?: string;
  folder_index?: SiteFolderIndexMode;
}

const SITE_CONFIG_KEYS = new Set(["not_found_page", "spa_fallback", "folder_index"]);

function invalid(reason: string): WorkerError {
  return new WorkerError(
    `${SITE_CONFIG_FILE} is invalid: ${reason}. Nothing was published and the live site is unchanged.`,
    SITE_CONFIG_INVALID_CODE,
    422,
  );
}

function parseSitePagePath(key: string, value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > 512 ||
    !value.startsWith("/") ||
    !value.endsWith(".html") ||
    value.includes("\\") ||
    value.includes("\0") ||
    value
      .slice(1)
      .split("/")
      .some((part) => !part || part.startsWith("."))
  ) {
    throw invalid(`"${key}" must be a site path to an .html file in the published folder, like "/404.html"`);
  }
  return value;
}

/** Validate the file's shape. Unknown keys fail, so a typo never publishes as silently ignored. */
export function parseSiteConfig(raw: unknown): SiteConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid("it must be a JSON object");
  const config: SiteConfig = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!SITE_CONFIG_KEYS.has(key)) throw invalid(`unknown key "${key}"`);
    if (key === "folder_index") {
      if (!SITE_FOLDER_INDEX_MODES.includes(value as SiteFolderIndexMode)) {
        throw invalid(`"folder_index" must be one of ${SITE_FOLDER_INDEX_MODES.map((m) => `"${m}"`).join(", ")}`);
      }
      config.folder_index = value as SiteFolderIndexMode;
    } else if (key === "not_found_page") {
      config.not_found_page = parseSitePagePath(key, value);
    } else {
      config.spa_fallback = parseSitePagePath(key, value);
    }
  }
  return config;
}

export function assertSiteConfigSize(bytes: number): void {
  if (!(bytes <= SITE_CONFIG_MAX_BYTES)) throw invalid(`it is larger than ${SITE_CONFIG_MAX_BYTES} bytes`);
}

export function parseSiteConfigFile(text: string): SiteConfig {
  assertSiteConfigSize(new TextEncoder().encode(text).byteLength);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw invalid("it is not valid JSON");
  }
  return parseSiteConfig(raw);
}

/** Fail the publish when a page key names a file the folder does not publish. */
export function assertSiteConfigPagesPublished(config: SiteConfig, publishedPaths: ReadonlySet<string>): void {
  for (const key of ["not_found_page", "spa_fallback"] as const) {
    const path = config[key];
    if (path && !publishedPaths.has(path)) throw invalid(`"${key}" names ${path}, which is not in the folder`);
  }
}

/**
 * The stored config, or null. Only the publish step writes the column, from
 * `parseSiteConfig`, so an unreadable value means a bug: serve the site as if it
 * had no config rather than guess.
 */
export function readStoredSiteConfig(raw: unknown, publishId: string | null): SiteConfig | null {
  if (raw == null) return null;
  try {
    return parseSiteConfig(raw);
  } catch {
    log.warn("stored site config is unreadable; serving without it", { publishId });
    return null;
  }
}

/**
 * The page rows a configured page may be stored at. A folder publish stores the
 * root `index.html` as `/` and a nested `x/index.html` as a page, so an
 * `.../index.html` value also tries its folder address; every other file keeps its own path.
 */
export function siteConfigPageCandidates(path: string): string[] {
  if (!path.endsWith("/index.html")) return [path];
  return [path.slice(0, -"/index.html".length) || "/", path];
}

/** A path whose last segment has no dot: an app route, never a missing file like `/a.css`. */
export function isExtensionlessSitePath(publicPath: string): boolean {
  return publicPath !== "/" && !publicPath.slice(publicPath.lastIndexOf("/") + 1).includes(".");
}

export interface SiteFallbackFile {
  status: 200 | 404;
  storage_path: string;
  content_type: string;
  size_bytes: number | string;
}

/**
 * The page a configured site answers a missing path with: the SPA fallback for
 * an extension-less path (status 200), otherwise the custom 404 page (status 404).
 * Null when the config names neither or the stored file is gone.
 */
export async function findSiteFallbackFile(
  pool: Pick<PgPool, "query">,
  publishId: string,
  config: SiteConfig,
  publicPath: string | null,
): Promise<SiteFallbackFile | null> {
  const useSpa = Boolean(config.spa_fallback && publicPath && isExtensionlessSitePath(publicPath));
  const page = useSpa ? config.spa_fallback : config.not_found_page;
  if (!page) return null;
  const res = await pool.query<Omit<SiteFallbackFile, "status">>(
    `SELECT matched.storage_path, matched.content_type, matched.size_bytes
       FROM (
         SELECT storage_path, content_type, size_bytes,
                array_position($2::text[], path) AS candidate_position, 0 AS source_priority
           FROM site_publish_pages
          WHERE publish_id = $1 AND path = ANY($2::text[])
         UNION ALL
         SELECT storage_path, content_type, size_bytes,
                array_position($2::text[], path) AS candidate_position, 1 AS source_priority
           FROM site_publish_assets
          WHERE publish_id = $1 AND path = ANY($2::text[])
       ) matched
      ORDER BY matched.candidate_position ASC, matched.source_priority ASC
      LIMIT 1`,
    [publishId, siteConfigPageCandidates(page)],
  );
  const row = res.rows[0];
  return row ? { ...row, status: useSpa ? 200 : 404 } : null;
}
