/**
 * Writes a preflight-approved file set to a local temp staging directory and
 * builds the matching `sites-publish-bundle` manifest input — the bridge
 * between `runGalleryPreflight`'s abstract file list and
 * `validatePublishBundleManifest`/`activateFilesystemBundle`, which both
 * require a real on-disk `sourceRoot`.
 */

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PUBLISH_BUNDLE_MANIFEST_VERSION } from "../sites-publish-bundle/constants.ts";
import { galleryBundleContentTypeForPath, type PublishBundleManifestInput } from "../sites-publish-bundle/manifest.ts";
import type { GalleryPreflightSource } from "./preflight.ts";

export type GalleryMaterializeRejectionCode = "GALLERY_MATERIALIZE_FILE_VANISHED";

export interface GalleryMaterializeRejection {
  code: GalleryMaterializeRejectionCode;
  path: string;
}

export type GalleryMaterializeResult =
  | { ok: true; sourceRoot: string; manifest: PublishBundleManifestInput }
  | { ok: false; rejections: GalleryMaterializeRejection[] };

/**
 * Materialize `files` (a preflight-approved closure) from `source` into a
 * fresh temp directory, hashing each as it's written. Caller owns cleanup —
 * `removeGalleryMaterializeStagingRoot` once the caller is done with
 * `sourceRoot` (after `validatePublishBundleManifest`/`activateFilesystemBundle`
 * have copied what they need out of it).
 *
 * A file preflight approved but that has since vanished fails the whole
 * materialize — a TOCTOU gap, not a partial-success state a caller should
 * paper over.
 */
export async function materializeGalleryBundle(
  source: GalleryPreflightSource,
  files: readonly string[],
): Promise<GalleryMaterializeResult> {
  const sourceRoot = await mkdtemp(join(tmpdir(), "gallery-publish-"));
  const rejections: GalleryMaterializeRejection[] = [];
  const manifestFiles: PublishBundleManifestInput["files"] = [];

  for (const path of files) {
    const bytes = await source.readBytes(path);
    if (bytes === null) {
      rejections.push({ code: "GALLERY_MATERIALIZE_FILE_VANISHED", path });
      continue;
    }
    const destination = join(sourceRoot, path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, bytes);
    manifestFiles.push({
      path,
      content_type: galleryBundleContentTypeForPath(path),
      size_bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }

  if (rejections.length > 0) {
    await removeGalleryMaterializeStagingRoot(sourceRoot);
    return { ok: false, rejections };
  }
  return {
    ok: true,
    sourceRoot,
    manifest: { schema_version: PUBLISH_BUNDLE_MANIFEST_VERSION, files: manifestFiles },
  };
}

export async function removeGalleryMaterializeStagingRoot(sourceRoot: string): Promise<void> {
  await rm(sourceRoot, { recursive: true, force: true });
}
