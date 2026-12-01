/**
 * Serves a confined capture's own `/artifacts/...` files straight from disk, so
 * the worker's renderers (PDF, screenshots, covers, PPTX) never call the
 * artifact route over HTTP and the route needs no "request came from loopback"
 * exemption. The egress guard hands this reader only URLs already inside the
 * capture's `allowedInternalPrefixes`; the file lookup below is the same
 * confined one the route uses.
 */
import { closeSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseGalleryArtifactPath } from "@/api/lib/gallery-artifact-path.ts";
import { confineGalleryPreviewFile } from "@/api/lib/gallery-preview-token.ts";
import {
  artifactFile,
  artifactStaticHeaders,
  openArtifactRootFile,
  resolveArtifactFileWithFallback,
  shouldServeDeckTokensFallback,
} from "@/api/routes/artifact-static.ts";
import { galleryFrozenContentDir, loadGalleryPublishConfig } from "@/gallery-publish/config.ts";
import { ARTIFACT_PATHS } from "@/shared/index.ts";
import type { AllowedInternalServer, ServedInternalResponse } from "./egress-guard.ts";

/** Largest single file a capture reads for its page (same bound as the fetch-based reader). */
const SERVED_FILE_MAX_BYTES = 16 * 1024 * 1024;
const ARTIFACTS_URL_PREFIX = "/artifacts/";
const EMPTY_DECK_TOKENS = ":root {}\n";

const notFound = (): ServedInternalResponse => ({ status: 404, headers: {}, body: Buffer.alloc(0) });

export function createArtifactDiskServer(
  options: { artifactsDir?: string; galleryPublishRoot?: string } = {},
): AllowedInternalServer {
  const artifactsDir = options.artifactsDir ?? resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR);
  const galleryPublishRoot = options.galleryPublishRoot ?? loadGalleryPublishConfig().publishRoot;

  return async (url, method) => {
    const request = new Request(url, { method });
    const { pathname } = new URL(url);
    if (!pathname.startsWith(ARTIFACTS_URL_PREFIX)) return notFound();
    const relPath = pathname.slice(ARTIFACTS_URL_PREFIX.length);
    const served = (contentType: string, body: Buffer): ServedInternalResponse => {
      const headers: Record<string, string> = {};
      artifactStaticHeaders({ request, contentType, cacheControl: "no-cache, must-revalidate" }).forEach(
        (value, name) => {
          headers[name] = value;
        },
      );
      return { status: 200, headers, body: method === "HEAD" ? Buffer.alloc(0) : body };
    };

    const gallery = parseGalleryArtifactPath(relPath);
    if (gallery.kind === "publish-bundle") {
      const filePath = await confineGalleryPreviewFile(
        galleryFrozenContentDir(galleryPublishRoot, gallery.galleryItemId, gallery.bundleDigest),
        gallery.encodedContentPath,
      );
      if (!filePath) return notFound();
      const file = artifactFile(filePath);
      if (file.size > SERVED_FILE_MAX_BYTES) throw new Error("capture file over its size limit");
      return served(file.type, Buffer.from(await file.arrayBuffer()));
    }
    if (gallery.kind !== "other" || relPath.startsWith("gallery/")) return notFound();

    const resolved = await resolveArtifactFileWithFallback(artifactsDir, relPath);
    if (resolved.kind === "forbidden") return { ...notFound(), status: 403 };
    if (resolved.kind === "not_found") return deckTokensOrNotFound(artifactsDir, relPath, served);
    const opened = await openArtifactRootFile(artifactsDir, resolved.filePath);
    if (opened.kind === "forbidden") return { ...notFound(), status: 403 };
    if (opened.kind !== "found") return deckTokensOrNotFound(artifactsDir, relPath, served);
    try {
      if (opened.size > SERVED_FILE_MAX_BYTES) throw new Error("capture file over its size limit");
      return served(resolved.file.type, readFileSync(opened.fd));
    } finally {
      closeSync(opened.fd);
    }
  };
}

/** The route answers a run's missing `deck-tokens.css` with an empty rule set; a capture must see the same. */
function deckTokensOrNotFound(
  artifactsDir: string,
  relPath: string,
  served: (contentType: string, body: Buffer) => ServedInternalResponse,
): ServedInternalResponse {
  return shouldServeDeckTokensFallback(artifactsDir, relPath)
    ? served("text/css; charset=utf-8", Buffer.from(EMPTY_DECK_TOKENS))
    : notFound();
}
