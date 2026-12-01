import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import type { PoolClient } from "pg";
import type { PgPool } from "@/db/pool.ts";
import { versionLocalAssetRefs } from "@/shared/html-asset-refs.ts";
import { ARTIFACT_PATHS, isValidUUID } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/index.ts";
import { distinctSitePublishPageRows, isFolderIndexSitePage } from "./site-publish-path.ts";

const log = createLogger("site-publish-pages");

/** One log line names at most this many archived paths; `count` carries the total. */
const ARCHIVED_PAGE_PATHS_LOGGED = 50;

export interface SitePublishSourceFile {
  id: string;
  name?: string;
  storage_path: string | null;
  size_bytes: number | string | null;
  source_run_id: string | null;
  metadata: unknown;
}

export interface SitePublishContext {
  teamId: string;
  projectId: string;
  siteId: string;
  publishId: string;
  homepagePath: string;
  /** The site's live version, by public path — see {@link loadLiveSitePublishFiles}. */
  liveFiles?: ReadonlyMap<string, LiveSitePublishFile>;
}

/** A file the site's live version already stored, with the checksum of those stored bytes. */
export interface LiveSitePublishFile {
  storagePath: string;
  checksumSha256: string;
  sizeBytes: number;
  contentType: string;
}

/**
 * The files of a site's live version, so the next publish can point an
 * unchanged file at the object already stored instead of writing a new copy.
 *
 * Publish objects are immutable and never deleted while any row references
 * them (account deletion is the only deleter, and it keeps referenced keys), so
 * two versions sharing one object keep rollback to either exact.
 * Pages are keyed by the `/…/index.html` path a folder publish reads them
 * from; a page whose stored bytes differ from its source (rewritten HTML)
 * simply never matches and is copied as before.
 */
export async function loadLiveSitePublishFiles(
  pool: Pick<PgPool, "query">,
  activePublishId: string | null,
): Promise<Map<string, LiveSitePublishFile>> {
  if (!activePublishId) return new Map();
  const rows = await pool.query<{
    path: string;
    storage_path: string;
    checksum_sha256: string;
    size_bytes: string | number;
    content_type: string;
  }>(
    `SELECT path, storage_path, checksum_sha256, size_bytes, content_type
       FROM site_publish_assets
      WHERE publish_id = $1 AND checksum_sha256 IS NOT NULL
     UNION ALL
     SELECT CASE WHEN path = '/' THEN '/index.html'
                 WHEN path LIKE '%/index.html' THEN path
                 ELSE path || '/index.html' END,
            storage_path, checksum_sha256, size_bytes, content_type
       FROM site_publish_pages
      WHERE publish_id = $1 AND checksum_sha256 IS NOT NULL`,
    [activePublishId],
  );
  return new Map(
    rows.rows.map((row) => [
      row.path,
      {
        storagePath: row.storage_path,
        checksumSha256: row.checksum_sha256,
        sizeBytes: Number(row.size_bytes),
        contentType: row.content_type,
      },
    ]),
  );
}

export interface SitePublishPageSnapshot {
  slug: string;
  path: string;
  /** A folder's page, stored at `sitePublishPageRowPath` so the public server serves it at `/x/`. */
  folderIndex?: boolean;
  /** The project path the page is built from, so a publish refused for a page collision can name the files. */
  sourcePath?: string;
  title: string;
  sourceRunId: string | null;
  sourcePhase: string | null;
  sourceStoragePath: string | null;
  storagePath: string;
  contentType: string;
  sizeBytes: number;
  checksumSha256: string | null;
}

export interface SitePublishAssetSnapshot {
  path: string;
  sourceRunId: string | null;
  sourcePhase: string | null;
  sourceStoragePath: string;
  storagePath: string;
  contentType: string;
  sizeBytes: number;
  checksumSha256: string | null;
}

export interface SitePublishConfiguredPage {
  slug: string;
  path: string;
  title: string;
  sourceRunId: string | null;
  sourcePhase: string | null;
  sourceStoragePath: string | null;
  status: string;
  /** The page's source is a folder's `index.html` (`isFolderIndexSitePage`). */
  folderIndex?: boolean;
  /** The project path of the page's source file, when it has one. */
  sourcePath?: string;
}

export interface SitePublishConfiguredAsset {
  path: string;
  /** The project path of the file a page's ref resolved to, so a refused publish can name colliding files. */
  sourcePath?: string;
  sourceRunId: string | null;
  sourcePhase: string | null;
  sourceStoragePath: string;
  contentType: string | null;
  sizeBytes: number | string | null;
}

interface ArtifactPage {
  slug: string;
  title: string;
  relPath: string;
}

interface ArtifactAsset {
  path: string;
  relPath: string;
  phase: string;
}

const MULTI_PAGE_PREFIXES = ["revision_edit_p_", "ui_design_p_"] as const;
const SCANNABLE_PHASES = ["ui_design", "polish", "revision_edit", "design"] as const;
const ARTIFACTS_DIR = resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR);
const ASSET_CONTENT_TYPES: Record<string, string> = {
  ".avif": "image/avif",
  ".css": "text/css; charset=utf-8",
  ".eot": "application/vnd.ms-fontobject",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".mp4": "video/mp4",
  ".otf": "font/otf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".webm": "video/webm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

export function publicPathForPageSlug(slug: string): string {
  return slug === "index" ? "/" : `/${slug}`;
}

export function pageSlugFromPublicPath(raw: string): string {
  const value = raw.trim() || "/";
  if (value === "/") return "index";
  return (
    value
      .replace(/^\//, "")
      .replace(/\/$/, "")
      .replace(/[^a-zA-Z0-9-]/g, "-")
      .toLowerCase() || "page"
  );
}

export function sitePublishPageKey(args: SitePublishContext & { slug: string }): string {
  return `teams/${args.teamId}/projects/${args.projectId}/sites/${args.siteId}/publishes/${args.publishId}/pages/${args.slug}/index.html`;
}

export function sitePublishAssetKey(args: SitePublishContext & { path: string }): string {
  return `teams/${args.teamId}/projects/${args.projectId}/sites/${args.siteId}/publishes/${args.publishId}/assets/${args.path.replace(/^\//, "")}`;
}

export function artifactHtmlPath(args: {
  artifactsRoot?: string;
  runId: string | null;
  relPath: string;
}): string | null {
  if (!args.runId || !isValidUUID(args.runId)) return null;
  const relPath = artifactRelPathForRun(args.runId, args.relPath);
  if (!relPath.endsWith(".html")) return null;
  const root = resolve(args.artifactsRoot ?? ARTIFACTS_DIR);
  const runDir = resolve(join(root, args.runId));
  const abs = resolve(join(runDir, relPath));
  if (!abs.startsWith(`${runDir}/`)) return null;
  return abs;
}

export function artifactAssetPath(args: {
  artifactsRoot?: string;
  runId: string | null;
  relPath: string;
}): string | null {
  if (!args.runId || !isValidUUID(args.runId)) return null;
  const relPath = artifactRelPathForRun(args.runId, args.relPath);
  if (relPath.endsWith(".html")) return null;
  const root = resolve(args.artifactsRoot ?? ARTIFACTS_DIR);
  const runDir = resolve(join(root, args.runId));
  const abs = resolve(join(runDir, relPath));
  if (!abs.startsWith(`${runDir}/`)) return null;
  return abs;
}

function artifactRelPathForRun(runId: string | null, relPath: string): string {
  if (!runId || !relPath.startsWith(`${runId}/`)) return relPath;
  return relPath.slice(runId.length + 1);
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

function phaseFromRelPath(relPath: string): string | null {
  const phase = relPath.split("/")[0];
  return phase || null;
}

function titleFromSlug(slug: string): string {
  if (slug === "index") return "Home";
  return slug
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

async function listHtmlFiles(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile() && entry.name.endsWith(".html")).map((entry) => entry.name);
  } catch {
    return [];
  }
}

async function listAssetFiles(dir: string, prefix = ""): Promise<string[]> {
  try {
    const entries = await readdir(join(dir, prefix), { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries) {
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (relPath.split("/").some((part) => part.startsWith("."))) continue;
      if (entry.isDirectory()) {
        files.push(...(await listAssetFiles(dir, relPath)));
      } else if (entry.isFile() && !entry.name.endsWith(".html")) {
        files.push(relPath);
      }
    }
    return files;
  } catch {
    return [];
  }
}

async function scanArtifactPages(runId: string | null, artifactsRoot?: string): Promise<ArtifactPage[]> {
  if (!runId || !isValidUUID(runId)) return [];
  const root = resolve(artifactsRoot ?? ARTIFACTS_DIR);
  const runDir = resolve(join(root, runId));
  let phases: string[];
  try {
    const entries = await readdir(runDir, { withFileTypes: true });
    phases = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }

  const pages = new Map<string, string>();
  for (const prefix of MULTI_PAGE_PREFIXES) {
    for (const phase of phases.filter((name) => name.startsWith(prefix))) {
      const slug = phase.slice(prefix.length);
      if (!slug || pages.has(slug)) continue;
      const files = await listHtmlFiles(join(runDir, phase));
      if (files.includes(ARTIFACT_PATHS.INDEX_HTML)) {
        pages.set(slug, `${phase}/${ARTIFACT_PATHS.INDEX_HTML}`);
      }
    }
  }
  if (pages.size > 0) {
    return [...pages.entries()]
      .sort(([a], [b]) => (a === "index" ? -1 : b === "index" ? 1 : a.localeCompare(b)))
      .map(([slug, relPath]) => ({ slug, title: titleFromSlug(slug), relPath }));
  }

  for (const phase of SCANNABLE_PHASES) {
    if (!phases.includes(phase)) continue;
    const files = await listHtmlFiles(join(runDir, phase));
    const flat = files
      .filter((file) => file.endsWith(".html"))
      .map((file) => {
        const slug = file.replace(/\.html$/, "") || "index";
        return { slug, title: titleFromSlug(slug), relPath: `${phase}/${file}` };
      });
    if (flat.length > 0) return flat;
  }

  return [];
}

function detectAssetContentType(absPath: string): string {
  return Bun.file(absPath).type || ASSET_CONTENT_TYPES[extname(absPath).toLowerCase()] || "application/octet-stream";
}

function contentTypeFromPath(path: string, fallback: string | null): string {
  return fallback || ASSET_CONTENT_TYPES[extname(path).toLowerCase()] || "application/octet-stream";
}

async function scanArtifactAssets(args: {
  runId: string | null;
  pages: SitePublishPageSnapshot[];
  artifactsRoot?: string;
}): Promise<ArtifactAsset[]> {
  if (!args.runId || !isValidUUID(args.runId)) return [];
  const root = resolve(args.artifactsRoot ?? ARTIFACTS_DIR);
  const runDir = resolve(join(root, args.runId));
  const phases = new Set<string>();
  for (const page of args.pages) {
    if (page.sourcePhase) phases.add(page.sourcePhase);
    if (page.sourceStoragePath && !isStorageKey(page.sourceStoragePath)) {
      const phase = phaseFromRelPath(page.sourceStoragePath);
      if (phase) phases.add(phase);
    }
  }

  const assets = new Map<string, ArtifactAsset>();
  for (const phase of phases) {
    const phaseDir = resolve(join(runDir, phase));
    if (!phaseDir.startsWith(`${runDir}/`)) continue;
    const files = await listAssetFiles(phaseDir);
    for (const file of files.sort()) {
      const path = `/${file}`;
      if (assets.has(path)) continue;
      assets.set(path, { path, relPath: `${phase}/${file}`, phase });
    }
  }
  return [...assets.values()].sort((a, b) => a.path.localeCompare(b.path));
}

async function sha256Stream(stream: ReadableStream): Promise<string> {
  const hasher = createHash("sha256");
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    hasher.update(value);
  }
  return hasher.digest("hex");
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function putVersionedHtml(args: {
  storage: StorageDriver;
  destinationKey: string;
  html: string;
  version: string;
  sourcePath?: string;
  idempotencyKey?: string;
}): Promise<{ changed: boolean; sizeBytes: number; checksumSha256: string }> {
  const versioned = versionLocalAssetRefs(args.html, args.version, { sourcePath: args.sourcePath });
  const bytes = new TextEncoder().encode(versioned);
  const stream = new Response(bytes).body;
  if (!stream) throw new Error(`Failed to create stream for ${args.destinationKey}`);
  await args.storage.put(args.destinationKey, stream, {
    contentType: "text/html; charset=utf-8",
    sizeBytes: bytes.byteLength,
    idempotencyKey: args.idempotencyKey,
  });
  return {
    changed: versioned !== args.html,
    sizeBytes: bytes.byteLength,
    checksumSha256: sha256Bytes(bytes),
  };
}

async function putArtifactPage(args: {
  storage: StorageDriver;
  sourceRunId: string;
  page: ArtifactPage;
  destinationKey: string;
  assetVersion: string;
  artifactsRoot?: string;
}): Promise<{ sizeBytes: number; checksumSha256: string }> {
  const abs = artifactHtmlPath({
    artifactsRoot: args.artifactsRoot,
    runId: args.sourceRunId,
    relPath: args.page.relPath,
  });
  if (!abs) throw new Error(`unsafe artifact page path: ${args.page.relPath}`);
  const file = Bun.file(abs);
  const sizeBytes = file.size;
  if (sizeBytes <= 0) throw new Error(`artifact page is empty: ${args.page.relPath}`);
  const html = await file.text();
  const published = await putVersionedHtml({
    storage: args.storage,
    destinationKey: args.destinationKey,
    html,
    version: args.assetVersion,
    sourcePath: args.page.relPath,
    idempotencyKey: `${args.sourceRunId}:${args.page.slug}`,
  });
  return { sizeBytes: published.sizeBytes, checksumSha256: published.checksumSha256 };
}

async function putArtifactAsset(args: {
  storage: StorageDriver;
  sourceRunId: string;
  asset: ArtifactAsset;
  destinationKey: string;
  artifactsRoot?: string;
}): Promise<{ contentType: string; sizeBytes: number; checksumSha256: string }> {
  const abs = artifactAssetPath({
    artifactsRoot: args.artifactsRoot,
    runId: args.sourceRunId,
    relPath: args.asset.relPath,
  });
  if (!abs) throw new Error(`unsafe artifact asset path: ${args.asset.relPath}`);
  const file = Bun.file(abs);
  const sizeBytes = file.size;
  if (sizeBytes <= 0) throw new Error(`artifact asset is empty: ${args.asset.relPath}`);
  const contentType = detectAssetContentType(abs);
  const checksumSha256 = await sha256Stream(file.stream());
  await args.storage.put(args.destinationKey, file.stream(), {
    contentType,
    sizeBytes,
    idempotencyKey: `${args.sourceRunId}:asset:${args.asset.relPath}`,
  });
  return { contentType, sizeBytes, checksumSha256 };
}

function isStorageKey(path: string): boolean {
  return path.startsWith("teams/");
}

async function copyStoragePage(args: {
  storage: StorageDriver;
  sourceStoragePath: string;
  destinationKey: string;
  assetVersion: string;
  sourcePath?: string;
}): Promise<{ sizeBytes: number; checksumSha256: string | null }> {
  const html = await new Response(await args.storage.getStream(args.sourceStoragePath)).text();
  const versioned = versionLocalAssetRefs(html, args.assetVersion, { sourcePath: args.sourcePath });
  if (versioned === html) {
    await args.storage.copy(args.sourceStoragePath, args.destinationKey);
    const head = await args.storage.head(args.destinationKey);
    const checksumSha256 = head ? await sha256Stream(await args.storage.getStream(args.destinationKey)) : null;
    return { sizeBytes: head?.size ?? 0, checksumSha256 };
  }
  const published = await putVersionedHtml({
    storage: args.storage,
    destinationKey: args.destinationKey,
    html,
    version: args.assetVersion,
    sourcePath: args.sourcePath,
  });
  return { sizeBytes: published.sizeBytes, checksumSha256: published.checksumSha256 };
}

/**
 * The live version's stored object for this path, when its bytes equal the
 * source's. `head().etag` is the content SHA-256 in both storage drivers, so
 * this reads one header instead of copying and re-reading the whole file.
 */
async function unchangedLiveFile(
  storage: StorageDriver,
  asset: SitePublishConfiguredAsset,
  liveFiles: ReadonlyMap<string, LiveSitePublishFile> | undefined,
): Promise<LiveSitePublishFile | null> {
  const live = liveFiles?.get(asset.path);
  if (!live) return null;
  const source = await storage.head(asset.sourceStoragePath);
  const contentType = contentTypeFromPath(asset.path, asset.contentType ?? source?.contentType ?? null);
  return source?.etag === live.checksumSha256 && contentType === live.contentType ? live : null;
}

async function copyStorageAsset(args: {
  storage: StorageDriver;
  asset: SitePublishConfiguredAsset;
  destinationKey: string;
}): Promise<{ contentType: string; sizeBytes: number; checksumSha256: string | null }> {
  await args.storage.copy(args.asset.sourceStoragePath, args.destinationKey);
  const head = await args.storage.head(args.destinationKey);
  const checksumSha256 = head ? await sha256Stream(await args.storage.getStream(args.destinationKey)) : null;
  return {
    contentType: contentTypeFromPath(args.asset.path, args.asset.contentType ?? head?.contentType ?? null),
    sizeBytes: head?.size ?? Number(args.asset.sizeBytes ?? 0),
    checksumSha256,
  };
}

/**
 * Choose which HTML a configured page should be materialized from.
 *
 * Prefers the CURRENT version of the page's backing project file
 * (`source_file_id` → live `project_files.storage_path`) over the frozen
 * `html_storage_path` captured at bind time — so a page always publishes its
 * latest edit, not a stale snapshot. Falls back to the current root artifact for
 * the homepage with no backing file, and to `html_storage_path` for
 * artifact-relpath pages that have no project-file backing at all.
 */
export function resolvePageSourceStoragePath(args: {
  pagePath: string;
  sourceFileId: string | null;
  htmlStoragePath: string | null;
  rootStoragePath: string | null;
  liveStorageByFileId: Map<string, string>;
}): string {
  if (args.sourceFileId) {
    const live = args.liveStorageByFileId.get(args.sourceFileId);
    if (live) return live;
  }
  if (args.pagePath === "/" && args.rootStoragePath) return args.rootStoragePath;
  return args.htmlStoragePath ?? "";
}

/**
 * Current storage keys for a set of project files, keyed by id.
 *
 * A page's `site_pages.html_storage_path` (and `metadata.source_file_id`) is
 * stamped when the page is bound and is NEVER advanced as the backing file gains
 * new versions — each version writes a distinct immutable storage key. Publishing
 * from that frozen key serves a stale page (the "regenerated the page but the
 * published site still shows the old broken images" bug). Pair with
 * `resolvePageSourceStoragePath` to re-resolve each page to its backing file's
 * CURRENT version.
 */
export async function loadCurrentStoragePaths(
  pool: PgPool,
  projectId: string,
  fileIds: string[],
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(fileIds)];
  if (uniqueIds.length === 0) return new Map();
  const res = await pool.query<{ id: string; storage_path: string | null }>(
    `SELECT id, storage_path
       FROM project_files
      WHERE project_id = $1
        AND id = ANY($2::uuid[])
        AND deleted_at IS NULL
        AND private_chat_id IS NULL
        AND storage_path IS NOT NULL`,
    [projectId, uniqueIds],
  );
  const map = new Map<string, string>();
  for (const row of res.rows) {
    if (row.storage_path) map.set(row.id, row.storage_path);
  }
  return map;
}

export async function materializeSitePublishPages(args: {
  storage: StorageDriver;
  sourceFile: SitePublishSourceFile;
  context: SitePublishContext;
  configuredPages?: SitePublishConfiguredPage[];
  artifactsRoot?: string;
}): Promise<SitePublishPageSnapshot[]> {
  const metadata = toJsonObject(args.sourceFile.metadata);
  const sourcePhase = typeof metadata.artifactPhase === "string" ? metadata.artifactPhase : null;
  const sourcePath = typeof metadata.source_path === "string" ? metadata.source_path : undefined;
  const manifestPages = await scanArtifactPages(args.sourceFile.source_run_id, args.artifactsRoot);
  // Collapsed before any page is written: page objects are keyed by slug, so a
  // duplicate written after the kept page could overwrite it.
  const configuredPages = distinctSitePublishPageRows(
    (args.configuredPages ?? []).filter((page) => page.status !== "archived" && Boolean(page.sourceStoragePath)),
  );
  const onlyDefaultRootConfigured =
    configuredPages.length === 1 &&
    configuredPages[0]?.path === "/" &&
    configuredPages[0]?.sourceStoragePath === args.sourceFile.storage_path;

  if (configuredPages.length > 0 && !(manifestPages.length > 1 && onlyDefaultRootConfigured)) {
    const snapshots: SitePublishPageSnapshot[] = [];
    for (const page of configuredPages) {
      const storagePath = sitePublishPageKey({ ...args.context, slug: page.slug });
      const rawSourceStoragePath = page.sourceStoragePath ?? "";
      const sourceStoragePath = isStorageKey(rawSourceStoragePath)
        ? rawSourceStoragePath
        : artifactRelPathForRun(page.sourceRunId ?? args.sourceFile.source_run_id, rawSourceStoragePath);
      const materialized = isStorageKey(sourceStoragePath)
        ? await copyStoragePage({
            storage: args.storage,
            sourceStoragePath,
            destinationKey: storagePath,
            assetVersion: args.context.publishId,
            sourcePath: rawSourceStoragePath === args.sourceFile.storage_path ? sourcePath : undefined,
          })
        : await putArtifactPage({
            storage: args.storage,
            sourceRunId: page.sourceRunId ?? args.sourceFile.source_run_id ?? "",
            page: { slug: page.slug, title: page.title, relPath: sourceStoragePath },
            destinationKey: storagePath,
            assetVersion: args.context.publishId,
            artifactsRoot: args.artifactsRoot,
          });
      snapshots.push({
        slug: page.slug,
        path: page.path,
        folderIndex: page.folderIndex,
        ...(page.sourcePath !== undefined ? { sourcePath: page.sourcePath } : {}),
        title: page.title,
        sourceRunId: page.sourceRunId,
        sourcePhase: page.sourcePhase,
        sourceStoragePath,
        storagePath,
        contentType: "text/html; charset=utf-8",
        sizeBytes: materialized.sizeBytes,
        checksumSha256: materialized.checksumSha256,
      });
    }
    return snapshots;
  }

  // Legacy generated runs keep each page at `/<slug>` with its phase assets at the site root, as before:
  // their sibling links resolve from the root, and republishing them reads these rows back as configured pages.
  if (args.sourceFile.source_run_id && manifestPages.length > 1) {
    const snapshots: SitePublishPageSnapshot[] = [];
    for (const page of manifestPages) {
      const storagePath = sitePublishPageKey({ ...args.context, slug: page.slug });
      const materialized = await putArtifactPage({
        storage: args.storage,
        sourceRunId: args.sourceFile.source_run_id,
        page,
        destinationKey: storagePath,
        assetVersion: args.context.publishId,
        artifactsRoot: args.artifactsRoot,
      });
      snapshots.push({
        slug: page.slug,
        path: publicPathForPageSlug(page.slug),
        title: page.title,
        sourceRunId: args.sourceFile.source_run_id,
        sourcePhase: phaseFromRelPath(page.relPath),
        sourceStoragePath: page.relPath,
        storagePath,
        contentType: "text/html; charset=utf-8",
        sizeBytes: materialized.sizeBytes,
        checksumSha256: materialized.checksumSha256,
      });
    }
    return snapshots;
  }

  if (!args.sourceFile.storage_path) throw new Error("source artifact has no storage path");
  const slug = pageSlugFromPublicPath(args.context.homepagePath);
  const storagePath = sitePublishPageKey({ ...args.context, slug });
  await copyStoragePage({
    storage: args.storage,
    sourceStoragePath: args.sourceFile.storage_path,
    destinationKey: storagePath,
    assetVersion: args.context.publishId,
    sourcePath,
  });
  const head = await args.storage.head(storagePath);
  const checksumSha256 = head ? await sha256Stream(await args.storage.getStream(storagePath)) : null;
  return [
    {
      slug,
      path: args.context.homepagePath || "/",
      folderIndex: isFolderIndexSitePage(args.context.homepagePath || "/", sourcePath ?? args.sourceFile.name),
      title: slug === "index" ? "Home" : titleFromSlug(slug),
      sourceRunId: args.sourceFile.source_run_id,
      sourcePhase,
      sourceStoragePath: args.sourceFile.storage_path,
      storagePath,
      contentType: "text/html; charset=utf-8",
      sizeBytes: head?.size ?? Number(args.sourceFile.size_bytes ?? 0),
      checksumSha256,
    },
  ];
}

export async function materializeSitePublishAssets(args: {
  storage: StorageDriver;
  sourceFile: SitePublishSourceFile;
  context: SitePublishContext;
  pages: SitePublishPageSnapshot[];
  configuredAssets?: SitePublishConfiguredAsset[];
  artifactsRoot?: string;
}): Promise<SitePublishAssetSnapshot[]> {
  const assets = await scanArtifactAssets({
    runId: args.sourceFile.source_run_id,
    pages: args.pages,
    artifactsRoot: args.artifactsRoot,
  });
  const snapshots: SitePublishAssetSnapshot[] = [];
  for (const asset of assets) {
    const storagePath = sitePublishAssetKey({ ...args.context, path: asset.path });
    const materialized = await putArtifactAsset({
      storage: args.storage,
      sourceRunId: args.sourceFile.source_run_id ?? "",
      asset,
      destinationKey: storagePath,
      artifactsRoot: args.artifactsRoot,
    });
    snapshots.push({
      path: asset.path,
      sourceRunId: args.sourceFile.source_run_id,
      sourcePhase: asset.phase,
      sourceStoragePath: asset.relPath,
      storagePath,
      contentType: materialized.contentType,
      sizeBytes: materialized.sizeBytes,
      checksumSha256: materialized.checksumSha256,
    });
  }
  const snapshottedPaths = new Set(snapshots.map((asset) => asset.path));
  for (const asset of args.configuredAssets ?? []) {
    if (snapshottedPaths.has(asset.path)) continue;
    const unchanged = await unchangedLiveFile(args.storage, asset, args.context.liveFiles);
    const storagePath = unchanged?.storagePath ?? sitePublishAssetKey({ ...args.context, path: asset.path });
    const materialized =
      unchanged ??
      (await copyStorageAsset({
        storage: args.storage,
        asset,
        destinationKey: storagePath,
      }));
    snapshots.push({
      path: asset.path,
      sourceRunId: asset.sourceRunId,
      sourcePhase: asset.sourcePhase,
      sourceStoragePath: asset.sourceStoragePath,
      storagePath,
      contentType: materialized.contentType,
      sizeBytes: materialized.sizeBytes,
      checksumSha256: materialized.checksumSha256,
    });
    snapshottedPaths.add(asset.path);
  }
  return snapshots;
}

/**
 * Archive the site's page records the publish no longer serves, inside the
 * publish transaction, and log their paths: a record can drop out on purpose
 * (a folder page now answers its `/x/index.html` address), and the owner should
 * be able to find out why it disappeared. The line is written before COMMIT, so
 * it holds only if that publish ends `published`.
 */
export async function archiveSitePagesOutsidePublish(
  client: Pick<PoolClient, "query">,
  args: { siteId: string; projectId: string; publishId: string; publishedPaths: string[] },
): Promise<void> {
  const archived = await client.query<{ path: string }>(
    `UPDATE site_pages
        SET status = 'archived',
            updated_at = NOW()
      WHERE site_id = $1
        AND status <> 'archived'
        AND NOT (path = ANY($2::text[]))
      RETURNING path`,
    [args.siteId, args.publishedPaths],
  );
  if (archived.rows.length === 0) return;
  const paths = archived.rows.map((row) => row.path).sort();
  log.info("site publish archiving page records", {
    siteId: args.siteId,
    projectId: args.projectId,
    publishId: args.publishId,
    count: paths.length,
    paths: paths.slice(0, ARCHIVED_PAGE_PATHS_LOGGED),
  });
}
