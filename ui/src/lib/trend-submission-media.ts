import type { GalleryItem } from "@/api/gallery";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const UPLOADED_COVER_PATTERN = new RegExp(`^/trends/${UUID}/uploads/${UUID}\\.(jpg|png|gif|webp)$`, "i");

export function trendCaseDescription(item: { metadata?: Record<string, unknown> | null }): string | null {
  for (const key of ["description", "summary"]) {
    const value = item.metadata?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

/**
 * The description travels inside the case metadata, which the server caps at
 * 8192 bytes of JSON text (MAX_METADATA_BYTES in
 * worker-engine/src/gallery-catalog/metadata.ts). 8000 leaves room for the
 * object wrapper and the other metadata keys.
 */
export const TREND_DESCRIPTION_MAX_BYTES = 8000;

const utf8 = new TextEncoder();

/** Bytes the description adds to the metadata JSON: UTF-8, with JSON escapes. */
export function trendDescriptionBytes(description: string): number {
  return utf8.encode(JSON.stringify(description)).length - 2;
}

/** Cut the description to the byte budget without splitting a character. */
export function clampTrendDescription(description: string): string {
  if (trendDescriptionBytes(description) <= TREND_DESCRIPTION_MAX_BYTES) return description;
  let kept = "";
  let bytes = 0;
  for (const char of description) {
    bytes += trendDescriptionBytes(char);
    if (bytes > TREND_DESCRIPTION_MAX_BYTES) break;
    kept += char;
  }
  return kept;
}

/**
 * Trend covers are uploaded and previewed at 16:9. Every frame that shows one uses this ratio, so no
 * card crops a cover's sides or top; `trend-cover-frame.test.ts` holds each trend-cover surface to it.
 */
export const TREND_COVER_ASPECT_CLASS = "aspect-video";

interface TrendTemplateMedia {
  posterUrl: string | null;
  videoUrl: string | null;
}

export function isUploadedCoverPath(url: string | null | undefined): boolean {
  return typeof url === "string" && UPLOADED_COVER_PATTERN.test(url);
}

export function resolveTrendTemplateMedia(item: GalleryItem): TrendTemplateMedia {
  const authorCover =
    isUploadedCoverPath(item.thumbnailUrl) || item.directMediaType === "image"
      ? (item.thumbnailUrl ?? item.directMediaUrl ?? null)
      : null;
  const authorMotion = item.motionUrl ?? (item.directMediaType === "video" ? (item.directMediaUrl ?? null) : null);
  return {
    posterUrl: authorCover ?? item.coverPosterUrl ?? item.thumbnailUrl ?? null,
    videoUrl: authorMotion ?? item.coverVideoUrl ?? null,
  };
}
