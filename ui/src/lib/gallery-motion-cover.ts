import type { GalleryItem } from "../api/gallery";
import { isUploadedCoverPath } from "./trend-submission-media";

/** Final public-card gate. L2 is held from release until L1 reaches full coverage. */
export function hasReadyGalleryMotionCover(item: GalleryItem): boolean {
  return Boolean(
    item.coverVideoUrl &&
      item.coverPosterUrl &&
      Number.isInteger(item.coverGeneration) &&
      (item.coverGeneration ?? 0) >= 1,
  );
}

/** Client defense-in-depth for every public Gallery media shape. */
export function hasReadyGalleryPublicMedia(item: GalleryItem): boolean {
  return (
    isUploadedCoverPath(item.thumbnailUrl) ||
    Boolean(item.directMediaUrl && item.directMediaType) ||
    hasReadyGalleryMotionCover(item)
  );
}
