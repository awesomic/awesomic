import type { GalleryFileKind } from "@/api/gallery";

/** A listed trend file. Only names, sizes and kinds ever reach the browser. */
interface TrendFile {
  path: string;
  size: number;
  kind?: GalleryFileKind;
}

export interface TrendTreeFile {
  name: string;
  /** Full path from the bundle root. */
  path: string;
  size: number;
  kind: GalleryFileKind;
}

export interface TrendTreeFolder {
  name: string;
  /** Full path from the bundle root; empty for the root. */
  path: string;
  folders: TrendTreeFolder[];
  files: TrendTreeFile[];
  /** Files anywhere below this folder. */
  fileCount: number;
  /** Bytes of every file below this folder. */
  totalBytes: number;
}

/** A folder with more files than this starts collapsed, so a big `assets/` doesn't bury the page. */
export const TREND_FOLDER_COLLAPSE_THRESHOLD = 8;

function emptyFolder(name: string, path: string): TrendTreeFolder {
  return { name, path, folders: [], files: [], fileCount: 0, totalBytes: 0 };
}

function safeSize(size: number): number {
  return Number.isFinite(size) && size > 0 ? size : 0;
}

export function buildTrendFileTree(files: TrendFile[]): TrendTreeFolder {
  const root = emptyFolder("", "");
  for (const file of files) {
    const parts = file.path.split("/").filter(Boolean);
    const name = parts.pop();
    if (!name) continue;
    const size = safeSize(file.size);
    let folder = root;
    folder.fileCount += 1;
    folder.totalBytes += size;
    for (const part of parts) {
      let next = folder.folders.find((candidate) => candidate.name === part);
      if (!next) {
        next = emptyFolder(part, folder.path ? `${folder.path}/${part}` : part);
        folder.folders.push(next);
      }
      folder = next;
      folder.fileCount += 1;
      folder.totalBytes += size;
    }
    folder.files.push({ name, path: [...parts, name].join("/"), size, kind: file.kind ?? "other" });
  }
  sortFolder(root);
  return root;
}

function sortFolder(folder: TrendTreeFolder) {
  folder.folders.sort((a, b) => a.name.localeCompare(b.name));
  folder.files.sort((a, b) => a.name.localeCompare(b.name));
  for (const child of folder.folders) sortFolder(child);
}

export function folderStartsOpen(folder: TrendTreeFolder): boolean {
  return folder.fileCount <= TREND_FOLDER_COLLAPSE_THRESHOLD;
}

/** Human file size: `0 B`, `512 B`, `4.2 KB`, `38 KB`, `1.2 MB`. Binary units, as file managers show them. */
export function formatTrendFileSize(bytes: number): string {
  const value = safeSize(bytes);
  if (value < 1024) return `${Math.round(value)} B`;
  const units = ["KB", "MB", "GB"];
  let scaled = value / 1024;
  let unit = 0;
  while (scaled >= 1024 && unit < units.length - 1) {
    scaled /= 1024;
    unit += 1;
  }
  const rounded = scaled < 10 ? Math.round(scaled * 10) / 10 : Math.round(scaled);
  // 1023.6 KB rounds to 1024 KB; show it as the next unit instead.
  if (rounded >= 1024 && unit < units.length - 1) return `1 ${units[unit + 1]}`;
  return `${rounded} ${units[unit]}`;
}

const KIND_LABEL: Record<GalleryFileKind, string> = {
  html: "HTML",
  style: "CSS",
  script: "Script",
  image: "Image",
  font: "Font",
  video: "Video",
  audio: "Audio",
  data: "Data",
  other: "File",
};

/** The short type shown on a row: the extension when it reads well (`PNG`, `WOFF2`), else the kind. */
export function trendFileTypeLabel(file: Pick<TrendTreeFile, "name" | "kind">): string {
  const dot = file.name.lastIndexOf(".");
  const extension = dot > 0 ? file.name.slice(dot + 1) : "";
  if (/^[a-z0-9]{1,5}$/i.test(extension)) {
    const upper = extension.toUpperCase();
    return upper === "HTM" ? "HTML" : upper;
  }
  return KIND_LABEL[file.kind];
}

interface TrendFilesSummary {
  count: number;
  bytes: number;
  /** The listing stopped at the server cap; the real count is higher. */
  truncated: boolean;
}

/** `24 files · 1.2 MB`, or `500+ files · 3.4 MB+` for a capped list. */
export function summarizeTrendFiles(
  files: TrendFile[],
  options: { truncated: boolean; totalBytes: number | null },
): TrendFilesSummary {
  const listedBytes = files.reduce((sum, file) => sum + safeSize(file.size), 0);
  return {
    count: files.length,
    bytes: options.totalBytes ?? listedBytes,
    truncated: options.truncated,
  };
}

export function trendFilesCountLabel(summary: Pick<TrendFilesSummary, "count" | "truncated">): string {
  if (summary.truncated) return `${summary.count}+ files`;
  return `${summary.count} ${summary.count === 1 ? "file" : "files"}`;
}
