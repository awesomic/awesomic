/**
 * Imports helpers — Feature 08.
 *
 * Pure functions consumed by ImportChip + ImportMenu + useImportPicker.
 * Registered in the helpers registry per the large-file rule.
 */

import type { ImportRow, ImportType } from "../api/imports";

const TYPE_LABEL: Record<ImportType, string> = {
  figma: "Figma",
  github: "GitHub",
  web_grab: "Web",
  file_folder: "Files",
  skill: "Skill",
  design_system: "Design System",
  project: "Project",
};

/**
 * Compact human-readable byte size. `1.2 KB`, `4.7 MB`, `512 B`.
 * Caps at TB so a malformed payload can't produce nonsense like 1.2e9 GB.
 */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ["KB", "MB", "GB", "TB"] as const;
  let value = n / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[i]}`;
}

/**
 * Render a chip-suitable summary for an import row. Examples:
 *   `Project · Acme website`
 *   `Code · 4 files (1.2 MB)`
 *   `Figma · brand.fig`
 *
 * Concrete payload shapes are only shipped for `project` and `file_folder`
 * this PR (per the v2 plan); other types fall back to `<TYPE> · <label>`.
 */
export function summarizeImport(row: ImportRow): string {
  const typeLabel = TYPE_LABEL[row.type];
  if (row.type === "file_folder") {
    const files = Array.isArray(row.payload.files) ? row.payload.files : [];
    const size = formatBytes(row.sizeBytes);
    const fileCount = files.length;
    const filesPart = `${fileCount} ${fileCount === 1 ? "file" : "files"}`;
    return `${typeLabel} · ${filesPart}${row.sizeBytes > 0 ? ` (${size})` : ""}`;
  }
  if (row.type === "web_grab") {
    const url = typeof row.payload.capturedUrl === "string" ? row.payload.capturedUrl : null;
    const host = url ? safeHostname(url) : null;
    return `${typeLabel} · ${host ?? row.label}`;
  }
  return `${typeLabel} · ${row.label}`;
}

function safeHostname(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

// ────────────────────────────────────────────────────────────────────
// File System Access API helpers (Code folder import — Req 5.1)
// ────────────────────────────────────────────────────────────────────

export interface WalkedFile {
  /** Path relative to the picked directory root, slash-separated. */
  path: string;
  size: number;
  /** The `File` handle so the caller can stream bytes during upload. */
  file: File;
}

export interface WalkOptions {
  /** Hard cap on total bytes selected. Default 20 MB. */
  capBytes?: number;
  /** Maximum directory depth before we stop descending. Default 10. */
  maxDepth?: number;
}

export interface WalkResult {
  files: WalkedFile[];
  totalBytes: number;
  /** True when the walk stopped early because of capBytes or maxDepth. */
  truncated: boolean;
  /** Reason the walk stopped, if it did. Useful for UX messaging. */
  truncatedReason?: "cap_bytes" | "max_depth";
}

const DEFAULT_CAP_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_DEPTH = 10;

/**
 * Recursively walk a `FileSystemDirectoryHandle` collecting every file
 * (skipping directories) until either `capBytes` is reached or `maxDepth`
 * is exceeded.
 *
 * Symlink loops can't actually occur inside the browser FS Access API
 * (Chromium's implementation already resolves symlinks at the OS layer
 * and exposes ordinary entries) — but we still track visited entries
 * defensively in case a future browser surfaces them, and gate on depth
 * so a deeply-nested project doesn't blow the call stack.
 */
export async function walkDirectoryHandle(
  handle: FileSystemDirectoryHandle,
  options: WalkOptions = {},
): Promise<WalkResult> {
  const capBytes = options.capBytes ?? DEFAULT_CAP_BYTES;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;

  const out: WalkedFile[] = [];
  let totalBytes = 0;
  let truncated = false;
  let truncatedReason: WalkResult["truncatedReason"];
  const visited = new Set<FileSystemHandle>();

  async function descend(dir: FileSystemDirectoryHandle, depth: number, prefix: string): Promise<void> {
    if (truncated) return;
    if (depth > maxDepth) {
      truncated = true;
      truncatedReason ??= "max_depth";
      return;
    }
    if (visited.has(dir)) return;
    visited.add(dir);

    // `values()` is async-iterable in the FS Access API.
    // @ts-expect-error TS lib doesn't yet model `values()` on FileSystemDirectoryHandle.
    for await (const entry of dir.values() as AsyncIterable<FileSystemHandle>) {
      if (truncated) return;
      if (visited.has(entry)) continue;
      if (entry.kind === "directory") {
        await descend(entry as FileSystemDirectoryHandle, depth + 1, `${prefix}${entry.name}/`);
      } else if (entry.kind === "file") {
        const fh = entry as FileSystemFileHandle;
        const file = await fh.getFile();
        if (totalBytes + file.size > capBytes) {
          truncated = true;
          truncatedReason ??= "cap_bytes";
          return;
        }
        out.push({ path: `${prefix}${file.name}`, size: file.size, file });
        totalBytes += file.size;
      }
    }
  }

  await descend(handle, 0, "");
  return { files: out, totalBytes, truncated, ...(truncatedReason ? { truncatedReason } : {}) };
}
