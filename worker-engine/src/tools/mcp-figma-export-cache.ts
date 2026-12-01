import {
  type FigmaAssetFormat,
  type FigmaAssetScale,
  getStoredAsset,
  putStoredAsset,
  syntheticAssetUrl,
} from "@/integrations/figma-asset-store.ts";
import { exportFigmaImages } from "@/integrations/figma-client.ts";

interface ExportThroughStoreArgs {
  fileKey: string;
  nodeIds: string[];
  format: FigmaAssetFormat;
  scale: FigmaAssetScale;
  token: string;
  authKind: "oauth" | "pat";
  fetchImpl?: typeof fetch;
  exportImpl?: typeof exportFigmaImages;
  fetchTimeoutMs?: number;
}

export interface ExportThroughStoreResult {
  images: Record<string, string>;
  hits: number;
  misses: number;
}

export async function exportFigmaImagesThroughStore(args: ExportThroughStoreArgs): Promise<ExportThroughStoreResult> {
  const { fileKey, nodeIds, format, scale, token, authKind } = args;
  const doFetch = args.fetchImpl ?? fetch;
  const doExport = args.exportImpl ?? exportFigmaImages;
  const fetchTimeoutMs = args.fetchTimeoutMs ?? 15_000;

  const images: Record<string, string> = {};
  const misses: string[] = [];
  let hits = 0;

  for (const nodeId of nodeIds) {
    const cached = await getStoredAsset(fileKey, nodeId, format, scale);
    if (cached) {
      images[nodeId] = syntheticAssetUrl(fileKey, nodeId, format, scale, cached.ext);
      hits += 1;
    } else {
      misses.push(nodeId);
    }
  }

  if (misses.length === 0) {
    return { images, hits, misses: 0 };
  }

  const result = await doExport({
    fileKey,
    nodeIds: misses,
    pat: token,
    authKind,
    format,
    scale,
  });

  for (const nodeId of misses) {
    const signedUrl = result.images[nodeId];
    if (!signedUrl) continue;
    const res = await doFetch(signedUrl, { signal: AbortSignal.timeout(fetchTimeoutMs) });
    if (!res.ok) continue;
    const contentType = res.headers.get("content-type") ?? "";
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength === 0) continue;
    const { ext } = await putStoredAsset(fileKey, nodeId, format, scale, buf, contentType);
    images[nodeId] = syntheticAssetUrl(fileKey, nodeId, format, scale, ext);
  }

  return { images, hits, misses: misses.length };
}
