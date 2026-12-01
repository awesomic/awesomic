import { basename, dirname, normalize } from "node:path";
import { ValidationError } from "@/shared/errors.ts";
import { AmbiguousSitePublishAssetsError } from "./site-publish-errors.ts";

/** Validate one project-relative publish path without banning ordinary dotfiles. */
export function normalizeSitePublishRelativePath(raw: string, field = "file_path"): string {
  const path = raw.trim();
  if (
    !path ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.includes("\0") ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    throw new ValidationError(`${field} must be a safe workspace-relative path`);
  }
  return path;
}

/**
 * The folder a site is served from: the deepest folder that holds every one of
 * its pages, `""` when that is the project root. A build that writes every page
 * into `out/` is served from `out/`; a site whose homepage is a slide in
 * `deck/slides/slide-01/` and whose other page is the project's `index.html`
 * is served from the project root, as those pages' `/…` refs expect.
 */
export function siteRootDirOf(pageSourcePaths: readonly string[]): string {
  let common: string[] | null = null;
  for (const pagePath of pageSourcePaths) {
    const dir = dirname(normalize(pagePath));
    const parts = dir === "." ? [] : dir.split("/");
    if (!common) {
      common = parts;
      continue;
    }
    let shared = 0;
    while (shared < common.length && shared < parts.length && common[shared] === parts[shared]) shared += 1;
    common = common.slice(0, shared);
  }
  return common?.join("/") ?? "";
}

/**
 * The project path a site-root-relative ref (`/assets/app.js`) names. The browser
 * resolves it against the folder the site is served from (`siteRootDirOf`), so a
 * site whose pages all live in `out/` loads `out/assets/app.js`.
 */
export function siteRootRelativeRefPath(ref: string, siteRootDir: string): string {
  const relative = normalize(ref).replace(/^\/+/, "");
  return siteRootDir ? normalize(`${siteRootDir}/${relative}`) : relative;
}

/**
 * Whether a site page is its folder's page: its source is a folder's
 * `index.html`, so every relative ref in it names a file beside it in that
 * folder. Such a page is served at `/x/` (the public server 308s `/x` there),
 * the same rule a folder publish applies to a nested `index.html`. Served at a
 * slashless `/x`, the browser would load `assets/a.png` from `/assets/a.png`,
 * and two folder pages with their own `assets/a.png` would claim one address.
 * The homepage `/` is the site root's page already, and a page path that
 * names an HTML file (`/x/index.html`, `/x.html`) is served as that file. A
 * dotted folder (`/v2.0`) is still a folder: the server tries `/v2.0/index.html`.
 */
export function isFolderIndexSitePage(publicPagePath: string, sourcePath: string | undefined): boolean {
  return (
    publicPagePath !== "/" &&
    !/\.html?$/i.test(basename(publicPagePath)) &&
    sourcePath !== undefined &&
    basename(sourcePath) === "index.html"
  );
}

/** The public folder a page's relative refs resolve against, as the browser does at the URL it is served from. */
export function sitePagePublicDir(publicPagePath: string, sourcePath: string | undefined): string {
  return isFolderIndexSitePage(publicPagePath, sourcePath) ? publicPagePath : dirname(publicPagePath);
}

/**
 * The path a published page row is stored and matched at. A folder's page is
 * stored at `/x/index.html`, which the public server serves at `/x/` and
 * 308-redirects `/x` to; every other page keeps its own path.
 */
export function sitePublishPageRowPath(page: { path: string; folderIndex?: boolean }): string {
  return page.folderIndex && page.path !== "/" ? `${page.path}/index.html` : page.path;
}

/**
 * Every published page row path, once each. A folder's page at `/x` and a page
 * registered at `/x/index.html` both answer `/x/`. From one source file that
 * is one page registered twice (page registration accepts both paths for one
 * file), so it publishes once as the folder page; the other page drops out of
 * the publish, and the publish archives its record. From different files it is the
 * same conflict as two files at one asset address, so it is refused the same
 * way, before the table's `UNIQUE (publish_id, path)` would.
 */
export function distinctSitePublishPageRows<
  T extends { path: string; folderIndex?: boolean; sourceStoragePath: string | null; sourcePath?: string },
>(pages: readonly T[]): T[] {
  const pageByRow = new Map<string, T>();
  for (const page of pages) {
    const row = sitePublishPageRowPath(page);
    const other = pageByRow.get(row);
    if (other === undefined) {
      pageByRow.set(row, page);
      continue;
    }
    if (page.sourceStoragePath === null || page.sourceStoragePath !== other.sourceStoragePath) {
      throw new AmbiguousSitePublishAssetsError([{ path: row, claimants: [other, page].map(describeSitePage) }]);
    }
    if (page.folderIndex) pageByRow.set(row, page);
  }
  return pages.filter((page) => pageByRow.get(sitePublishPageRowPath(page)) === page);
}

/** A page as whoever fixes a collision finds it: the file it is built from, and the page address it was given. */
function describeSitePage(page: { path: string; sourcePath?: string }): string {
  return `${page.sourcePath ?? "a page with no project file"} (page ${page.path})`;
}

/** SQL for when a file row's current version was written, as epoch-microsecond text (NULL when unknown). */
export function currentVersionWrittenUsSql(fileRow: string): string {
  return `(SELECT (EXTRACT(EPOCH FROM v.created_at) * 1000000)::bigint::text
               FROM project_file_versions v
              WHERE v.id = ${fileRow}.current_version_id)`;
}

/** A version's write time in epoch microseconds; NaN when unknown, so it never wins `latestFolderChainClaim`. */
export function contentWrittenAtUs(writtenUs: string | null | undefined): number {
  return writtenUs === null || writtenUs === undefined ? Number.NaN : Number(writtenUs);
}

/**
 * Of the claims on one project path that point at different bytes, the one a
 * publish may serve: the only claim whose live folder chain puts it at that
 * path (the row the workspace writer updates), and only when its current
 * version is the latest content write among all the claims. A flat twin or a
 * moved copy saved later (a Files save by id) holds newer bytes, so then
 * nothing wins and the publish refuses. Undefined means still ambiguous.
 */
export function latestFolderChainClaim<T>(
  claims: readonly T[],
  claim: { inFolderChainAtPath: (claim: T) => boolean; writtenAtUs: (claim: T) => number },
): T | undefined {
  const inFolder = claims.filter(claim.inFolderChainAtPath);
  const folderClaim = inFolder.length === 1 ? inFolder[0] : undefined;
  if (folderClaim === undefined) return undefined;
  const written = claim.writtenAtUs(folderClaim);
  return claims.every((other) => claim.writtenAtUs(other) <= written) ? folderClaim : undefined;
}
