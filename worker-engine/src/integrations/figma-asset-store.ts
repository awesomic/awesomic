import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

export function assetStoreRoot(): string {
  return process.env.FIGMA_ASSET_STORE_ROOT ?? "/app/worker-engine/figma-asset-store";
}

export const ASSET_STORE_ROOT = assetStoreRoot();

export type FigmaAssetFormat = "svg" | "png" | "jpg" | "pdf";
export type FigmaAssetScale = 1 | 2 | 3 | 4;

const SAFE_TOKEN_RE = /^[A-Za-z0-9:_-]+$/;

const CONTENT_TYPE_TO_EXT: Record<string, string> = {
  "image/svg+xml": "svg",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "application/pdf": "pdf",
};

const FORMAT_TO_EXT: Record<FigmaAssetFormat, string> = {
  svg: "svg",
  png: "png",
  jpg: "jpg",
  pdf: "pdf",
};

function assertSafeToken(value: string, label: string): void {
  if (!SAFE_TOKEN_RE.test(value)) {
    throw new Error(`figma-asset-store: invalid ${label} "${value}" — must match ${SAFE_TOKEN_RE}`);
  }
}

export function safeNodeId(nodeId: string): string {
  assertSafeToken(nodeId, "nodeId");
  return nodeId.replace(/:/g, "-");
}

export function extFromContentType(contentType: string, fallbackFormat: FigmaAssetFormat): string {
  const base = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return CONTENT_TYPE_TO_EXT[base] ?? FORMAT_TO_EXT[fallbackFormat];
}

function fileBase(nodeId: string, format: FigmaAssetFormat, scale: FigmaAssetScale): string {
  return `${safeNodeId(nodeId)}_${format}_${scale}`;
}

export function assetDirFor(fileKey: string): string {
  assertSafeToken(fileKey, "fileKey");
  return join(assetStoreRoot(), fileKey);
}

export interface StoredAsset {
  path: string;
  bytes: Buffer;
  ext: string;
}

export async function getStoredAsset(
  fileKey: string,
  nodeId: string,
  format: FigmaAssetFormat,
  scale: FigmaAssetScale,
): Promise<StoredAsset | null> {
  assertSafeToken(fileKey, "fileKey");
  assertSafeToken(nodeId, "nodeId");
  const dir = assetDirFor(fileKey);
  const base = fileBase(nodeId, format, scale);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return null;
  }
  const match = entries.find((name) => {
    const dot = name.lastIndexOf(".");
    if (dot <= 0) return false;
    return name.slice(0, dot) === base;
  });
  if (!match) return null;
  const path = join(dir, match);
  try {
    const s = await stat(path);
    if (!s.isFile() || s.size === 0) return null;
  } catch {
    return null;
  }
  const bytes = await readFile(path);
  const dot = match.lastIndexOf(".");
  const ext = match.slice(dot + 1);
  return { path, bytes, ext };
}

/**
 * Returns the first cached asset for a node regardless of format/scale.
 * Used by the UI preview endpoint when the client doesn't know which
 * variant the agent cached (scale + format are picked per generation,
 * not per attach). Priority: svg > png > jpg > pdf, then lowest scale.
 */
export async function findAnyStoredAsset(fileKey: string, nodeIdSafe: string): Promise<StoredAsset | null> {
  assertSafeToken(fileKey, "fileKey");
  assertSafeToken(nodeIdSafe, "nodeIdSafe");
  const dir = assetDirFor(fileKey);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return null;
  }
  const prefix = `${nodeIdSafe}_`;
  const matches = entries.filter((name) => name.startsWith(prefix));
  if (matches.length === 0) return null;

  const FORMAT_RANK: Record<string, number> = { svg: 0, png: 1, jpg: 2, pdf: 3 };
  matches.sort((a, b) => {
    const ap = a.slice(prefix.length).split(/[_.]/);
    const bp = b.slice(prefix.length).split(/[_.]/);
    const af = ap[0] ?? "";
    const bf = bp[0] ?? "";
    const fr = (FORMAT_RANK[af] ?? 99) - (FORMAT_RANK[bf] ?? 99);
    if (fr !== 0) return fr;
    const as = Number.parseInt(ap[1] ?? "9", 10);
    const bs = Number.parseInt(bp[1] ?? "9", 10);
    return as - bs;
  });

  const match = matches[0];
  if (!match) return null;
  const path = join(dir, match);
  try {
    const s = await stat(path);
    if (!s.isFile() || s.size === 0) return null;
  } catch {
    return null;
  }
  const bytes = await readFile(path);
  const dot = match.lastIndexOf(".");
  const ext = match.slice(dot + 1);
  return { path, bytes, ext };
}

export async function putStoredAsset(
  fileKey: string,
  nodeId: string,
  format: FigmaAssetFormat,
  scale: FigmaAssetScale,
  bytes: Buffer,
  contentType: string,
): Promise<{ path: string; ext: string }> {
  assertSafeToken(fileKey, "fileKey");
  assertSafeToken(nodeId, "nodeId");
  const dir = assetDirFor(fileKey);
  await mkdir(dir, { recursive: true });
  const ext = extFromContentType(contentType, format);
  const path = join(dir, `${fileBase(nodeId, format, scale)}.${ext}`);
  await writeFile(path, bytes);
  return { path, ext };
}

export async function deleteStoredAssets(fileKey: string): Promise<number> {
  assertSafeToken(fileKey, "fileKey");
  const dir = assetDirFor(fileKey);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return 0;
  }
  let count = 0;
  for (const name of entries) {
    try {
      await rm(join(dir, name));
      count += 1;
    } catch {
      // ignore
    }
  }
  try {
    await rm(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
  return count;
}

export function syntheticAssetUrl(
  fileKey: string,
  nodeId: string,
  format: FigmaAssetFormat,
  scale: FigmaAssetScale,
  ext: string,
): string {
  assertSafeToken(fileKey, "fileKey");
  assertSafeToken(nodeId, "nodeId");
  return `https://somic-figma-store.local/${fileKey}/${fileBase(nodeId, format, scale)}.${ext}`;
}

export const SYNTHETIC_HOST = "somic-figma-store.local";

export interface ParsedSyntheticUrl {
  fileKey: string;
  nodeIdSafe: string;
  format: FigmaAssetFormat;
  scale: FigmaAssetScale;
  ext: string;
  absolutePath: string;
}

export function parseSyntheticAssetUrl(rawUrl: string): ParsedSyntheticUrl | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.hostname.toLowerCase() !== SYNTHETIC_HOST) return null;
  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.length !== 2) return null;
  const fileKey = segments[0] ?? "";
  const filename = segments[1] ?? "";
  if (!SAFE_TOKEN_RE.test(fileKey)) return null;
  const dot = filename.lastIndexOf(".");
  if (dot <= 0) return null;
  const stem = filename.slice(0, dot);
  const ext = filename.slice(dot + 1);
  const stemParts = stem.split("_");
  if (stemParts.length < 3) return null;
  const scaleStr = stemParts[stemParts.length - 1] ?? "";
  const formatStr = stemParts[stemParts.length - 2] ?? "";
  const nodeIdSafe = stemParts.slice(0, -2).join("_");
  if (!nodeIdSafe || !SAFE_TOKEN_RE.test(nodeIdSafe)) return null;
  if (!(formatStr === "svg" || formatStr === "png" || formatStr === "jpg" || formatStr === "pdf")) return null;
  const scaleNum = Number.parseInt(scaleStr, 10);
  if (!(scaleNum === 1 || scaleNum === 2 || scaleNum === 3 || scaleNum === 4)) return null;
  if (!/^[A-Za-z0-9]+$/.test(ext)) return null;
  const absolutePath = join(assetStoreRoot(), fileKey, filename);
  return {
    fileKey,
    nodeIdSafe,
    format: formatStr,
    scale: scaleNum as FigmaAssetScale,
    ext,
    absolutePath,
  };
}
