import type { ProjectFile } from "@/api/files";
import type { SitePage } from "@/api/sites";
import { listHtmlNamedFiles } from "@/lib/site-html-files";

export const AUTO_PAGE_SOURCE = "__auto__";
export const CREATE_NEW_PAGE_TARGET = "__new_page__";

export function isPublishableHtmlFile(file: ProjectFile): boolean {
  return file.mimeType === "text/html" || file.name.toLowerCase().endsWith(".html");
}

export function selectPublishableHtmlFiles(files: ProjectFile[]): ProjectFile[] {
  return files.filter(isPublishableHtmlFile).sort((a, b) => pageSourcePath(a).localeCompare(pageSourcePath(b)));
}

/** The project's publishable HTML files, sorted by source path. */
export async function listPublishableHtmlFiles(projectId: string, signal?: AbortSignal): Promise<ProjectFile[]> {
  return selectPublishableHtmlFiles(await listHtmlNamedFiles(projectId, signal));
}

export function pageSourcePath(file: ProjectFile): string {
  return getProjectFileSourcePath(file) ?? file.name;
}

export function pageSourceFileName(file: ProjectFile): string {
  return pageSourcePath(file).split("/").pop() ?? file.name;
}

/**
 * Keep the path segments that distinguish same-named source files when a
 * compact picker cannot show the complete path. The full path remains available
 * in the open option and its external preview link.
 *
 * Returns every file's display path by id. Only files sharing a name are
 * compared, and each suffix length is counted once per group, so hundreds of
 * generated `index.html` files stay cheap instead of comparing every pair.
 */
export function pageSourceDisplayPaths(files: ProjectFile[]): Map<string, string> {
  const byName = new Map<string, ProjectFile[]>();
  for (const file of files) {
    const name = pageSourceFileName(file);
    const group = byName.get(name);
    if (group) group.push(file);
    else byName.set(name, [file]);
  }
  const displayPaths = new Map<string, string>();
  for (const sameName of byName.values()) addDisplayPaths(sameName, displayPaths);
  return displayPaths;
}

function addDisplayPaths(sameName: ProjectFile[], displayPaths: Map<string, string>): void {
  const entries = sameName.map((file) => ({
    file,
    path: pageSourcePath(file),
    segments: pageSourcePath(file).split("/").filter(Boolean),
  }));
  let unresolved = entries.filter((entry) => {
    if (entry.segments.length > 2) return true;
    displayPaths.set(entry.file.id, entry.path);
    return false;
  });
  const deepest = Math.max(0, ...unresolved.map((entry) => entry.segments.length));
  for (let suffixLength = 2; suffixLength < deepest && unresolved.length > 0; suffixLength += 1) {
    const suffixCounts = new Map<string, number>();
    for (const entry of entries) {
      const suffix = entry.segments.slice(-suffixLength).join("/");
      suffixCounts.set(suffix, (suffixCounts.get(suffix) ?? 0) + 1);
    }
    unresolved = unresolved.filter((entry) => {
      if (suffixLength >= entry.segments.length) return true;
      const suffix = entry.segments.slice(-suffixLength).join("/");
      if (suffixCounts.get(suffix) !== 1) return true;
      displayPaths.set(entry.file.id, `…/${suffix}`);
      return false;
    });
  }
  for (const entry of unresolved) displayPaths.set(entry.file.id, entry.path);
}

export const SITE_PAGES_PER_VIEW = 20;

/** Pages whose public path or title contains the query, case-insensitively. */
export function filterSitePages(pages: SitePage[], query: string): SitePage[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return pages;
  return pages.filter((page) => page.path.toLowerCase().includes(needle) || page.title.toLowerCase().includes(needle));
}

interface SitePagesView {
  pages: SitePage[];
  /** Zero-based view index, clamped so a shrinking list never shows an empty view. */
  viewIndex: number;
  viewCount: number;
  /** One-based position of the first and last shown page; both 0 when nothing is shown. */
  first: number;
  last: number;
}

export function sliceSitePages(pages: SitePage[], viewIndex: number): SitePagesView {
  const viewCount = Math.max(1, Math.ceil(pages.length / SITE_PAGES_PER_VIEW));
  const clamped = Math.min(Math.max(0, viewIndex), viewCount - 1);
  const start = clamped * SITE_PAGES_PER_VIEW;
  const shown = pages.slice(start, start + SITE_PAGES_PER_VIEW);
  return {
    pages: shown,
    viewIndex: clamped,
    viewCount,
    first: shown.length > 0 ? start + 1 : 0,
    last: start + shown.length,
  };
}

export function derivePagePathFromFileName(fileName: string): string {
  const stem = fileName
    .split("/")
    .pop()
    ?.replace(/\.html?$/i, "")
    .trim();
  if (!stem || stem.toLowerCase() === "index") return "/";
  const slug = stem
    .replace(/[^a-zA-Z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  return slug ? `/${slug}` : "/";
}

export function derivePageTitleFromFileName(fileName: string): string {
  const stem = fileName
    .split("/")
    .pop()
    ?.replace(/\.html?$/i, "")
    .trim();
  if (!stem || stem.toLowerCase() === "index") return "Home";
  return stem
    .replace(/^[-_.\s]+|[-_.\s]+$/g, "")
    .replace(/[-_.]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

export function findProjectFileForPreviewPath(files: ProjectFile[], previewPath: string | null): ProjectFile | null {
  const normalizedPreviewPath = normalizePathToken(previewPath);
  if (!normalizedPreviewPath) return null;
  const previewBasename = basename(normalizedPreviewPath);
  const exact = files.find((file) =>
    [file.name, getProjectFileSourcePath(file), file.storagePath]
      .map(normalizePathToken)
      .includes(normalizedPreviewPath),
  );
  if (exact) return exact;
  return (
    files.find((file) =>
      [file.name, getProjectFileSourcePath(file), file.storagePath]
        .map(normalizePathToken)
        .some((candidate) => candidate === previewBasename || basename(candidate) === previewBasename),
    ) ?? null
  );
}

export function resolveDefaultPageTarget(pages: SitePage[], file: ProjectFile | null): string {
  if (!file) return CREATE_NEW_PAGE_TARGET;
  const storagePath = normalizePathToken(file.storagePath);
  const derivedPath = derivePagePathFromFileName(file.name);
  const sourceMatched = storagePath
    ? pages.find((page) => normalizePathToken(page.htmlStoragePath) === storagePath)
    : null;
  if (sourceMatched) return sourceMatched.id;
  const pathMatched = pages.find((page) => page.path === derivedPath);
  return pathMatched?.id ?? CREATE_NEW_PAGE_TARGET;
}

function getProjectFileSourcePath(file: ProjectFile): string | null {
  const sourcePath = file.metadata?.sourcePath ?? file.metadata?.source_path;
  return typeof sourcePath === "string" ? sourcePath : null;
}

function normalizePathToken(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/^\/+/, "").toLowerCase();
}

function basename(value: string): string {
  return value.split("/").pop() ?? value;
}
