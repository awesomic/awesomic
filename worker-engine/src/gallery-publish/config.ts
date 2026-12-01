/**
 * Gallery-publish configuration — single module for its env reads, matching
 * the pattern in `config/projects-config.ts` (AGENTS.md § Non-negotiable implementation rules: centralise
 * `process.env` access rather than reading it inline at call sites).
 *
 * `publishRoot` MUST live under `<artifactsDir>/gallery` (the default): the
 * generic `GET /artifacts/<relPath>` route serves a frozen copy's files from
 * there, but only to the worker itself (the cover renderer and the screenshot
 * capture, over loopback) — every outside request for a bundle path is a 404.
 * Owners and admins preview a copy through a signed `gallery-preview/` link
 * that resolves to this same directory. `galleryFrozenContentUrl` below is
 * the one place that assumes this exact layout; changing
 * `GALLERY_PUBLISH_ROOT` to point elsewhere silently breaks those reads.
 */

import { join } from "node:path";
import { ARTIFACT_PATHS } from "../shared/artifact-paths.ts";
import {
  FILESYSTEM_PROOF_BUNDLES_DIRECTORY,
  FILESYSTEM_PROOF_CONTENT_DIRECTORY,
} from "../sites-publish-bundle/filesystem-proof.ts";

export const GALLERY_ARTIFACT_PREFIX = "gallery" as const;

export interface GalleryPublishConfig {
  /** Root directory holding every gallery item's own proofRoot subdirectory (absolute path). */
  publishRoot: string;
}

let cached: GalleryPublishConfig | null = null;

export function loadGalleryPublishConfig(): GalleryPublishConfig {
  if (cached) return cached;
  const publishRoot =
    process.env.GALLERY_PUBLISH_ROOT ?? join(process.cwd(), ARTIFACT_PATHS.ROOT_DIR, GALLERY_ARTIFACT_PREFIX);
  cached = { publishRoot };
  return cached;
}

/** Test helper — clears the memoised config so the next call re-reads env. */
export function resetGalleryPublishConfigForTesting(): void {
  cached = null;
}

/**
 * The worker-internal URL path of a frozen copy's file, under the generic
 * `GET /artifacts/<relPath>` route — mirrors `activateFilesystemBundle`'s own
 * on-disk layout (`<proofRoot>/bundles/<bundleDigest>/content/<relativePath>`)
 * under the `gallery/<galleryItemId>/...` prefix. The route serves it only to
 * a direct loopback request; it is never handed to a browser. Each path
 * segment is URL-encoded once; the route decodes it once.
 */
export function galleryFrozenContentUrl(galleryItemId: string, bundleDigest: string, relativePath: string): string {
  const encodedPath = relativePath.split("/").map(encodeURIComponent).join("/");
  return `/artifacts/${GALLERY_ARTIFACT_PREFIX}/${galleryItemId}/${FILESYSTEM_PROOF_BUNDLES_DIRECTORY}/${bundleDigest}/${FILESYSTEM_PROOF_CONTENT_DIRECTORY}/${encodedPath}`;
}

/**
 * The on-disk directory holding an active publish's frozen files — the same
 * layout `galleryFrozenContentUrl` names over HTTP, but as a filesystem
 * path for server-side reads (e.g. Clone Design copying from the frozen
 * copy instead of the live source, so a clone never reads a mutable session
 * after freezing).
 */
export function galleryFrozenContentDir(publishRoot: string, galleryItemId: string, bundleDigest: string): string {
  return join(
    publishRoot,
    galleryItemId,
    FILESYSTEM_PROOF_BUNDLES_DIRECTORY,
    bundleDigest,
    FILESYSTEM_PROOF_CONTENT_DIRECTORY,
  );
}
