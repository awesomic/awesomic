/**
 * Standalone HTML renderer — produce self-contained .html files with every
 * referenced asset inlined as a data URL or inline `<style>` block.
 *
 * Output mapping by scan kind:
 *   landing_page (single page) → one .html
 *   site (multi-page)          → .zip of one .html per page
 *   presentation               → .zip of one .html per slide
 *
 * Inlining scope (per page):
 *   - `<img src="…">` / `<source src>` / `<video src>` / `<audio src>` /
 *     `poster` / `srcset` URL parts → base64 data URL.
 *   - `<link rel="stylesheet">` → `<style>` block; `url(…)` inside the CSS
 *     is recursively rewritten to data URLs (covers fonts via @font-face
 *     and background images).
 *   - inline `style="background-image: url(…)"` → data URL.
 *
 * Size guards (per-file, Req 5.2):
 *   - > 20 MB  → metadata.warning includes "large_export".
 *   - > 50 MB  → throw ExportTooLargeError → 413 EXPORT_TOO_LARGE.
 * For multi-page outputs the cap applies per file; the aggregate zip is not
 * additionally bounded — a 5-page site each at 30 MB is fine.
 */

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve as pathResolve } from "node:path";
import JSZip from "jszip";
import { registerRenderer } from "../registry.ts";
import { type ExportArtifactEntry, NoHtmlArtifactError, scanArtifactsForExport } from "../scan.ts";
import type { ExportRenderer, ExportRenderInput, ExportRenderResult } from "../types.ts";

const SOFT_SIZE_BYTES = 20 * 1024 * 1024;
const HARD_SIZE_BYTES = 50 * 1024 * 1024;

export class ExportTooLargeError extends Error {
  readonly code = "export_too_large" as const;
  constructor(public readonly sizeBytes: number) {
    super(`Standalone HTML would be ${(sizeBytes / 1024 / 1024).toFixed(1)} MB — exceeds the 50 MB limit`);
    this.name = "ExportTooLargeError";
  }
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".bmp": "image/bmp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".css": "text/css",
};

function mimeFor(filePath: string): string {
  return MIME_BY_EXT[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

function isInlinable(ref: string): boolean {
  if (!ref) return false;
  const trimmed = ref.trim();
  if (trimmed.startsWith("data:") || trimmed.startsWith("blob:")) return false;
  if (/^[a-z]+:\/\//i.test(trimmed)) return false;
  if (trimmed.startsWith("//")) return false;
  if (trimmed.startsWith("#") || trimmed.startsWith("mailto:") || trimmed.startsWith("tel:")) return false;
  return true;
}

function resolveAssetPath(phaseDir: string, ref: string): string | null {
  const clean = ref.replace(/[#?].*$/, "");
  if (!clean) return null;
  const rel = clean.startsWith("/") ? clean.slice(1) : clean;
  const candidate = pathResolve(join(phaseDir, rel));
  const phaseResolved = pathResolve(phaseDir);
  if (!candidate.startsWith(`${phaseResolved}/`) && candidate !== phaseResolved) {
    return null;
  }
  return candidate;
}

async function fileSizeOrZero(path: string): Promise<number> {
  try {
    const s = await stat(path);
    return s.size;
  } catch {
    return 0;
  }
}

async function readAsDataUrl(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return `data:${mimeFor(filePath)};base64,${bytes.toString("base64")}`;
}

async function inlineCssUrls(css: string, cssDir: string): Promise<string> {
  const pattern = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
  const matches = [...css.matchAll(pattern)];
  if (matches.length === 0) return css;

  const replacements = new Map<string, string>();
  for (const m of matches) {
    const ref = m[2] ?? "";
    if (replacements.has(ref) || !isInlinable(ref)) continue;
    const assetPath = resolveAssetPath(cssDir, ref);
    if (!assetPath) continue;
    try {
      replacements.set(ref, await readAsDataUrl(assetPath));
    } catch {
      // Asset not found — leave the original url() in place.
    }
  }

  return css.replace(pattern, (full, quote, ref) => {
    const replacement = replacements.get(ref);
    return replacement ? `url(${quote}${replacement}${quote})` : full;
  });
}

async function inlineStylesheets(html: string, phaseDir: string): Promise<string> {
  const pattern = /<link\s+([^>]*\brel\s*=\s*["']stylesheet["'][^>]*)>/gi;
  const matches = [...html.matchAll(pattern)];
  if (matches.length === 0) return html;

  let out = html;
  for (const m of matches) {
    const attrs = m[1] ?? "";
    const hrefMatch = attrs.match(/href\s*=\s*["']([^"']+)["']/i);
    if (!hrefMatch) continue;
    const href = hrefMatch[1] ?? "";
    if (!isInlinable(href)) continue;
    const cssPath = resolveAssetPath(phaseDir, href);
    if (!cssPath) continue;
    try {
      const css = await readFile(cssPath, "utf8");
      const inlined = await inlineCssUrls(css, dirname(cssPath));
      const styleBlock = `<style>\n${inlined}\n</style>`;
      out = out.replace(m[0] ?? "", styleBlock);
    } catch {
      // Missing CSS — leave the <link> alone.
    }
  }
  return out;
}

async function inlineMediaSrc(html: string, phaseDir: string): Promise<string> {
  const tagPattern = /<(img|source|video|audio)\s+([^>]*?)>/gi;
  const refs = new Set<string>();
  for (const m of html.matchAll(tagPattern)) {
    const attrs = m[2] ?? "";
    const srcMatch = attrs.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
    const posterMatch = attrs.match(/\bposter\s*=\s*["']([^"']+)["']/i);
    if (srcMatch?.[1] && isInlinable(srcMatch[1])) refs.add(srcMatch[1]);
    if (posterMatch?.[1] && isInlinable(posterMatch[1])) refs.add(posterMatch[1]);
  }

  for (const m of html.matchAll(/\bsrcset\s*=\s*["']([^"']+)["']/gi)) {
    const list = m[1] ?? "";
    for (const entry of list.split(",")) {
      const url = entry.trim().split(/\s+/)[0] ?? "";
      if (isInlinable(url)) refs.add(url);
    }
  }

  for (const m of html.matchAll(/style\s*=\s*["'][^"']*url\(\s*['"]?([^'")]+)['"]?\s*\)[^"']*["']/gi)) {
    const ref = m[1] ?? "";
    if (isInlinable(ref)) refs.add(ref);
  }

  const replacements = new Map<string, string>();
  for (const ref of refs) {
    const assetPath = resolveAssetPath(phaseDir, ref);
    if (!assetPath) continue;
    try {
      replacements.set(ref, await readAsDataUrl(assetPath));
    } catch {
      // Missing asset — skip.
    }
  }

  if (replacements.size === 0) return html;

  let out = html;
  for (const [ref, dataUrl] of replacements) {
    const escaped = ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(escaped, "g"), dataUrl);
  }
  return out;
}

async function estimateInlinedSize(html: string, phaseDir: string): Promise<number> {
  const refs = new Set<string>();
  for (const m of html.matchAll(/<link\s+[^>]*\bhref\s*=\s*["']([^"']+)["']/gi)) {
    if (m[1] && isInlinable(m[1])) refs.add(m[1]);
  }
  for (const m of html.matchAll(/\b(?:src|poster)\s*=\s*["']([^"']+)["']/gi)) {
    if (m[1] && isInlinable(m[1])) refs.add(m[1]);
  }
  for (const m of html.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/gi)) {
    if (m[1] && isInlinable(m[1])) refs.add(m[1]);
  }

  let total = Buffer.byteLength(html, "utf8");
  for (const ref of refs) {
    const path = resolveAssetPath(phaseDir, ref);
    if (!path) continue;
    total += await fileSizeOrZero(path);
  }
  return Math.floor(total * 1.34); // base64 inflation
}

interface InlinedPage {
  outputName: string;
  bytes: Buffer;
}

async function inlineEntry(entry: ExportArtifactEntry, signal: AbortSignal): Promise<InlinedPage> {
  if (signal.aborted) throw new Error("Export aborted");

  const html = await readFile(entry.htmlPath, "utf8");
  const estimated = await estimateInlinedSize(html, entry.phaseDir);
  if (estimated > HARD_SIZE_BYTES) {
    throw new ExportTooLargeError(estimated);
  }

  // Inline order: stylesheets first because their `<style>` output may itself
  // contain url(...)s already converted to data URLs by inlineCssUrls.
  let inlined = await inlineStylesheets(html, entry.phaseDir);
  inlined = await inlineMediaSrc(inlined, entry.phaseDir);

  const finalBytes = Buffer.from(inlined, "utf8");
  if (finalBytes.byteLength > HARD_SIZE_BYTES) {
    throw new ExportTooLargeError(finalBytes.byteLength);
  }
  return { outputName: entry.outputName, bytes: finalBytes };
}

async function renderStandaloneHtml(input: ExportRenderInput): Promise<ExportRenderResult> {
  const scan = await scanArtifactsForExport(input.artifactRoot, { selectedPhases: input.selectedPhases });
  if (!scan) throw new NoHtmlArtifactError();
  if (scan.entries.length === 0) throw new NoHtmlArtifactError("No entry HTML found to inline");

  const inlined: InlinedPage[] = [];
  for (const entry of scan.entries) {
    inlined.push(await inlineEntry(entry, input.signal));
  }

  const exportsDir = join(input.artifactRoot, "exports");
  await mkdir(exportsDir, { recursive: true });

  // Single page → one .html. Multi-page → zip of per-page .html.
  if (inlined.length === 1) {
    const page = inlined[0]!;
    const filePath = join(exportsDir, "standalone.html");
    await writeFile(filePath, page.bytes);
    return {
      filePath,
      contentType: "text/html",
      filename: `${input.projectName}.html`,
      sizeBytes: page.bytes.byteLength,
      metadata: {
        kind: scan.kind,
        ...(page.bytes.byteLength > SOFT_SIZE_BYTES ? { warning: "large_export" } : {}),
      },
    };
  }

  const zip = new JSZip();
  let aggregateBytes = 0;
  let anyLarge = false;
  for (const page of inlined) {
    zip.file(page.outputName, page.bytes);
    aggregateBytes += page.bytes.byteLength;
    if (page.bytes.byteLength > SOFT_SIZE_BYTES) anyLarge = true;
  }

  const zipBytes = await zip.generateAsync({
    type: "uint8array",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });
  const filePath = join(exportsDir, "standalone-html.zip");
  await writeFile(filePath, zipBytes);

  return {
    filePath,
    contentType: "application/zip",
    filename: `${input.projectName}-html.zip`,
    sizeBytes: zipBytes.byteLength,
    metadata: {
      kind: scan.kind,
      page_count: inlined.length,
      uncompressed_bytes: aggregateBytes,
      ...(anyLarge ? { warning: "large_export" } : {}),
    },
  };
}

const standaloneHtmlRenderer: ExportRenderer = {
  format: "standalone_html",
  render: renderStandaloneHtml,
};

registerRenderer(standaloneHtmlRenderer);

export { standaloneHtmlRenderer };
