import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { parseSyntheticAssetUrl, SYNTHETIC_HOST } from "@/integrations/figma-asset-store.ts";
import type { Logger } from "@/shared/logger.ts";

const ASSETS_SUBDIR = "assets";
const FETCH_TIMEOUT_MS = 8_000;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_ASSETS = 32;
const ALLOWED_PREFIXES = ["image/"];
const KNOWN_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".svg", ".gif", ".avif"]);
const IMG_SRC_RE = /<img\b[^>]*\bsrc\s*=\s*(["'])([^"']+)\1/gi;
const HTML_FILENAMES = ["index.html", "slide.html"];

const PRIVATE_IPV4_RE = /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[0-1])\.|0\.|255\.255\.255\.255$)/;

function isUntrustedHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === "localhost" || h === "0.0.0.0") return true;
  if (h.includes(":")) return true;
  if (PRIVATE_IPV4_RE.test(h)) return true;
  if (!h.includes(".")) return true;
  return false;
}

function isFigmaSignedUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (host === SYNTHETIC_HOST) return true;
  if (isUntrustedHost(parsed.hostname)) return false;
  if (host === "figma.com" || host.endsWith(".figma.com")) return true;
  if (/^figma-alpha-api\.s3(?:[.-][\w-]+)*\.amazonaws\.com$/.test(host)) return true;
  return false;
}

function isSyntheticUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    return u.protocol === "https:" && u.hostname.toLowerCase() === SYNTHETIC_HOST;
  } catch {
    return false;
  }
}

async function readSyntheticAsset(rawUrl: string, log: Logger): Promise<FetchOutcome & { ext?: string }> {
  const parsed = parseSyntheticAssetUrl(rawUrl);
  if (!parsed) {
    log.warn("figma synthetic url rejected — malformed", { url: rawUrl });
    return { ok: false };
  }
  try {
    const bytes = new Uint8Array(await readFile(parsed.absolutePath));
    if (bytes.byteLength === 0) {
      log.warn("figma synthetic url — zero bytes on disk", { url: rawUrl, path: parsed.absolutePath });
      return { ok: false };
    }
    const contentType = CONTENT_TYPE_BY_EXT[parsed.ext.toLowerCase()] ?? "application/octet-stream";
    return { ok: true, bytes, contentType, ext: parsed.ext };
  } catch (err) {
    log.warn("figma synthetic url — disk read failed", {
      url: rawUrl,
      path: parsed.absolutePath,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false };
  }
}

const CONTENT_TYPE_BY_EXT: Record<string, string> = {
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  pdf: "application/pdf",
};

const CONTENT_TYPE_TO_EXT: Record<string, string> = {
  "image/svg+xml": ".svg",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/avif": ".avif",
};

function extFromContentType(contentType: string): string | null {
  const base = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return CONTENT_TYPE_TO_EXT[base] ?? null;
}

function safeFilename(url: string, index: number, contentType: string): string {
  const ctExt = extFromContentType(contentType);

  // Synthetic URLs encode (file_key, node_id, format, scale). Use those to
  // build a content-addressed filename so cross-file swaps in a revision
  // don't collide on the figma-0/1/2 index. The previous index scheme tied
  // every URL to whatever asset occupied that slot in the parent run — so
  // an agent swapping `synthetic://fileA/Logo` for `synthetic://fileB/Avatar`
  // ended up pointed at the parent run's figma-0.png (Logo) because
  // pathExists() short-circuited the write of new bytes.
  if (url.includes(SYNTHETIC_HOST)) {
    const parts = parseSyntheticAssetUrl(url);
    if (parts) {
      const shortKey = parts.fileKey.slice(0, 10);
      const ext = ctExt ?? `.${parts.ext}`;
      return `figma-${shortKey}-${parts.nodeIdSafe}-${parts.format}${parts.scale}${ext}`;
    }
  }

  // Content-Type wins. Figma signed URLs encode `bucket=figma-alpha&...` in
  // the query string and the path is just `/resize/thumbnails/<uuid>` — no
  // extension to read. Trusting the URL produced `.png` filenames that
  // contained SVG bytes; the browser then served them with `Content-Type:
  // image/png` (from filename), and the image broke.
  if (ctExt) return `figma-${index}${ctExt}`;
  // Fall back to URL pathname (handles non-Figma edge cases or future CDN
  // shapes that do encode an extension).
  let pathname = "";
  try {
    pathname = new URL(url).pathname;
  } catch {
    return `figma-${index}.bin`;
  }
  const ext = extname(pathname).toLowerCase();
  return `figma-${index}${KNOWN_EXTENSIONS.has(ext) ? ext : ".bin"}`;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    const s = await stat(p);
    return s.isFile() && s.size > 0;
  } catch {
    return false;
  }
}

type FetchOutcome = { ok: true; bytes: Uint8Array; contentType: string } | { ok: false };

async function fetchFigmaAsset(url: string, fetchImpl: typeof fetch, log: Logger): Promise<FetchOutcome> {
  try {
    const res = await fetchImpl(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) {
      log.warn("figma asset rejected — redirect not followed (SSRF guard)", {
        url,
        status: res.status,
      });
      return { ok: false };
    }
    if (!res.ok) {
      log.warn("figma asset fetch non-2xx", { url, status: res.status });
      return { ok: false };
    }
    const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
    if (!ALLOWED_PREFIXES.some((p) => contentType.startsWith(p))) {
      log.warn("figma asset rejected — unsupported content-type", { url, contentType });
      return { ok: false };
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_BYTES) {
      log.warn("figma asset rejected — size out of range", { url, bytes: bytes.byteLength });
      return { ok: false };
    }
    return { ok: true, bytes, contentType };
  } catch (err) {
    log.warn("figma asset fetch failed", {
      url,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false };
  }
}

export interface PersistFigmaAssetsResult {
  filesScanned: number;
  urlsFound: number;
  downloaded: number;
  failed: number;
  rewrittenOccurrences: number;
}

export interface PersistFigmaAssetsOptions {
  phaseDir: string;
  log: Logger;
  fetchImpl?: typeof fetch;
  maxAssets?: number;
}

/**
 * Post-step hook: scan generated HTML in `phaseDir` for Figma signed asset
 * URLs, download each into `phaseDir/assets/`, rewrite the HTML so `<img src>`
 * points at the local file. Idempotent — already-downloaded files are reused.
 *
 * Why: `figma_export_frame` returns signed CDN URLs (`api-cdn.figma.com`,
 * `figma-alpha-api.s3...`) that expire in ~30 days. Without this hook the
 * artifact silently breaks once the URL expires. With it, the artifact is
 * self-contained.
 *
 * Failures are logged and skipped. A bad URL leaves its `<img src>`
 * unchanged so retry / manual recovery is possible.
 */
export async function persistFigmaAssetsInPhase(opts: PersistFigmaAssetsOptions): Promise<PersistFigmaAssetsResult> {
  const { phaseDir, log } = opts;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const maxAssets = opts.maxAssets ?? MAX_ASSETS;

  const result: PersistFigmaAssetsResult = {
    filesScanned: 0,
    urlsFound: 0,
    downloaded: 0,
    failed: 0,
    rewrittenOccurrences: 0,
  };

  const htmlPaths: string[] = [];
  for (const name of HTML_FILENAMES) {
    const p = join(phaseDir, name);
    if (await pathExists(p)) htmlPaths.push(p);
  }
  if (htmlPaths.length === 0) return result;

  const assetsDir = join(phaseDir, ASSETS_SUBDIR);
  await mkdir(assetsDir, { recursive: true });

  const urlToLocal = new Map<string, string>();

  for (const htmlPath of htmlPaths) {
    result.filesScanned += 1;
    const html = await readFile(htmlPath, "utf-8");
    const candidateUrls = new Set<string>();
    for (const match of html.matchAll(IMG_SRC_RE)) {
      const raw = match[2];
      if (raw && isFigmaSignedUrl(raw)) candidateUrls.add(raw);
    }
    result.urlsFound += candidateUrls.size;

    let index = urlToLocal.size;
    for (const url of candidateUrls) {
      if (urlToLocal.has(url)) continue;
      if (urlToLocal.size >= maxAssets) {
        log.warn("figma asset persistence: per-run cap reached", { phaseDir, cap: maxAssets });
        break;
      }
      const outcome = isSyntheticUrl(url)
        ? await readSyntheticAsset(url, log)
        : await fetchFigmaAsset(url, fetchImpl, log);
      if (!outcome.ok) {
        result.failed += 1;
        continue;
      }
      // Filename extension is derived from the response Content-Type, not
      // the URL pathname — Figma signed URLs have no extension in the path.
      // Using a wrong extension makes the artifact server serve SVG bytes
      // with `image/png` from the filename, and the browser fails to render.
      const filename = safeFilename(url, index, outcome.contentType);
      index += 1;
      const target = join(assetsDir, filename);
      try {
        if (!(await pathExists(target))) {
          await writeFile(target, outcome.bytes);
        }
        urlToLocal.set(url, `./${ASSETS_SUBDIR}/${filename}`);
        result.downloaded += 1;
      } catch (err) {
        log.warn("figma asset write failed", { url, target, error: String(err) });
        result.failed += 1;
      }
    }

    if (urlToLocal.size === 0) continue;

    let rewritten = html;
    for (const [url, localPath] of urlToLocal) {
      const parts = rewritten.split(url);
      if (parts.length > 1) {
        result.rewrittenOccurrences += parts.length - 1;
        rewritten = parts.join(localPath);
      }
    }
    if (rewritten !== html) {
      await writeFile(htmlPath, rewritten);
    }
  }

  return result;
}
