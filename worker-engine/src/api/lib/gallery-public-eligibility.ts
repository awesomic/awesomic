type GalleryItemAlias = "gi" | "gallery_items";

const UPLOADED_MEDIA_PATTERN =
  "'^/trends/' || ALIAS.id::text || '/uploads/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.(jpg|png|gif|webm|mp4|webp|mov)$'";

/**
 * Whether the item's active cover pointer resolves to a ready, positive-generation
 * render for the current frozen source publish. One of the media options below.
 */
export function publicGalleryReadyCoverExists(itemAlias: GalleryItemAlias): string {
  return `EXISTS (
        SELECT 1
          FROM gallery_cover_renders public_cover
         WHERE public_cover.id = ${itemAlias}.active_cover_render_id
           AND public_cover.gallery_item_id = ${itemAlias}.id
           AND public_cover.status = 'ready'
           AND public_cover.source_publish_id = ${itemAlias}.active_publish_id
           AND public_cover.generation >= 1
      )`;
}

/** Public eligibility for an author-uploaded still, a strict row-bound direct upload, or a ready frozen cover. */
export function publicGalleryMediaEligibilityExists(itemAlias: GalleryItemAlias): string {
  const uploaded = UPLOADED_MEDIA_PATTERN.replaceAll("ALIAS", itemAlias);
  return `(${itemAlias}.thumbnail_url ~ (${uploaded}) OR ${itemAlias}.submitted_url ~ (${uploaded}) OR ${publicGalleryReadyCoverExists(itemAlias)})`;
}

/**
 * Whether a trend is visible to the public: published, approved, and backed by
 * eligible media. Every public read (list, detail, sections, similar, liked
 * list) and every public write target (like, copy) uses this one predicate.
 */
export function publicGalleryItemVisible(itemAlias: GalleryItemAlias): string {
  return `(${itemAlias}.is_published = TRUE AND ${itemAlias}.status = 'approved' AND ${publicGalleryMediaEligibilityExists(itemAlias)})`;
}
