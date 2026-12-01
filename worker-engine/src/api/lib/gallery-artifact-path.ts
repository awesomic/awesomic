import { isValidUUID } from "@/shared/index.ts";

export const GALLERY_BUNDLE_DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const LEGACY_GALLERY_THUMBNAIL = /^([0-9a-f-]{36})\.jpg$/i;

/**
 * Every shape below `gallery/`, named so the gate admits exactly these: a
 * frozen copy's file, a legacy screenshot thumbnail, or anything else (the
 * publish state file, a stray path) which nobody outside the worker reads.
 * `encodedContentPath` stays URL-encoded: `confineGalleryPreviewFile` decodes it once.
 */
export type GalleryArtifactPath =
  | { kind: "publish-bundle"; galleryItemId: string; bundleDigest: string; encodedContentPath: string }
  | { kind: "legacy-thumbnail"; galleryItemId: string }
  | { kind: "other" };

export function parseGalleryArtifactPath(relPath: string): GalleryArtifactPath {
  const segments = relPath.split("/");
  if (segments[0] !== "gallery") return { kind: "other" };

  const thumbnail = segments.length === 2 ? LEGACY_GALLERY_THUMBNAIL.exec(segments[1] ?? "") : null;
  if (thumbnail?.[1] && isValidUUID(thumbnail[1])) {
    return { kind: "legacy-thumbnail", galleryItemId: thumbnail[1].toLowerCase() };
  }

  const [, galleryItemId, bundles, bundleDigest, contentDirectory, ...contentPath] = segments;
  if (
    bundles === "bundles" &&
    galleryItemId &&
    isValidUUID(galleryItemId) &&
    bundleDigest &&
    GALLERY_BUNDLE_DIGEST_PATTERN.test(bundleDigest) &&
    contentDirectory === "content" &&
    contentPath.length > 0 &&
    contentPath.every((segment) => segment && segment !== "." && segment !== "..")
  ) {
    return { kind: "publish-bundle", galleryItemId, bundleDigest, encodedContentPath: contentPath.join("/") };
  }
  return { kind: "other" };
}
