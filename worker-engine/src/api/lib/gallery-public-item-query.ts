/**
 * The one public Trends item projection: the columns, the author/publish/cover
 * joins, the social counts, and the row → response mappers. Every public read
 * (list, detail, sections, similar, liked list, profile showcase) builds on it,
 * so a card looks the same wherever it is served.
 *
 * Two mappers, on purpose. `mapPublicItemRow` is an explicit allow-list: the
 * cover, the motion and uploaded media, the story metadata, the social counts
 * and whether the trend can be remixed — never a URL or id that leads to the
 * trend's real files (`runId`, `submittedUrl`, the frozen-copy URL, the
 * publish id) and never who reviewed or added it. `mapManagedItemRow` keeps
 * the full shape for the submitter's own submissions and the admin screens.
 * Neither carries a URL to the frozen copy: the copy is served only to the
 * worker itself and through a short-lived private preview link.
 */
import { readGalleryMetadataJsonb, readGalleryTagsJsonb } from "@/gallery-catalog/metadata.ts";
import { projectAdminGalleryCoverFields, projectGalleryCoverFields } from "@/gallery-covers/types.ts";
import { parseGalleryUploadUrl } from "../routes/gallery-upload.ts";
import { resolvePreviewSource } from "./gallery-preview-source.ts";

/**
 * `SELECT … FROM gallery_items gi …joins` for public trends, without a WHERE.
 * Callers add `WHERE ${publicGalleryItemVisible("gi")}` plus their own filter.
 *
 * `viewerParam` is the 1-based index of a nullable UUID parameter holding the
 * signed-in viewer; it feeds `liked_by_me` and `submitted_by_viewer`. Without it
 * both are always FALSE.
 */
/**
 * Whether the active publish (`gp`, the `gi.active_publish_id` join) is a
 * ready frozen copy Remix can copy from. Every query mapped by
 * `mapPublicItemRow`/`mapManagedItemRow` selects it `AS active_copy_ready`;
 * the mapper adds the rest of the Remix verdict (`isRemixable`).
 */
export const GALLERY_ACTIVE_COPY_READY_SQL = `COALESCE(gp.status = 'ready' AND gp.manifest_hash IS NOT NULL, FALSE)`;

export function publicGalleryItemSelect(viewerParam?: number): string {
  const likedByMe = viewerParam
    ? `EXISTS (SELECT 1 FROM gallery_likes viewer_like
                WHERE viewer_like.gallery_item_id = gi.id AND viewer_like.user_id = $${viewerParam}::uuid)`
    : "FALSE";
  // The author's own view: their private profile hides submitted_by, but not from themselves.
  const submittedByViewer = viewerParam ? `COALESCE(gi.submitted_by = $${viewerParam}::uuid, FALSE)` : "FALSE";
  return `SELECT gi.id, gi.title, gi.category, gi.thumbnail_url, gi.motion_url, gi.tags, gi.metadata, gi.models,
             gi.access_type, gi.sort_order, gi.submitted_url, gi.run_id, gi.created_at,
             gi.active_publish_id, gi.unrecoverable_reason,
             active_cover.id AS active_cover_render_id, active_cover.status AS active_cover_render_status,
             active_cover.generation AS active_cover_generation,
             CASE
               WHEN su.profile_public = TRUE AND su.disabled IS NOT TRUE THEN gi.submitted_by
               ELSE NULL
             END AS submitted_by,
             CASE
               WHEN su.profile_public = TRUE AND su.disabled IS NOT TRUE THEN su.name
               ELSE NULL
             END AS submitted_by_name,
             su.avatar_url AS author_avatar_url, su.profile_public AS author_profile_public,
             su.disabled AS author_disabled,
             (SELECT COUNT(*)::integer FROM gallery_likes item_like WHERE item_like.gallery_item_id = gi.id) AS like_count,
             (SELECT COUNT(*)::integer FROM gallery_item_copies item_copy WHERE item_copy.gallery_item_id = gi.id) AS copy_count,
             ${likedByMe} AS liked_by_me,
             ${submittedByViewer} AS submitted_by_viewer,
             ${GALLERY_ACTIVE_COPY_READY_SQL} AS active_copy_ready
      FROM gallery_items gi
      LEFT JOIN users su ON gi.submitted_by = su.id
      LEFT JOIN gallery_publishes gp ON gp.id = gi.active_publish_id
      LEFT JOIN gallery_cover_renders active_cover
        ON active_cover.id = gi.active_cover_render_id
       AND active_cover.gallery_item_id = gi.id
       AND active_cover.status = 'ready'
       AND active_cover.source_publish_id = gi.active_publish_id
       AND active_cover.generation >= 1`;
}

// biome-ignore lint/suspicious/noExplicitAny: DB rows come from many differently shaped queries.
function mapMediaFields(r: any) {
  const uploadedAsset = parseGalleryUploadUrl(r.submitted_url);
  const assetPath = uploadedAsset
    ? `/trends/${uploadedAsset.itemId}/uploads/${uploadedAsset.mediaId}.${uploadedAsset.ext}`
    : null;
  const storedMotion = parseGalleryUploadUrl(r.motion_url);
  const motionUrl = storedMotion
    ? `/api/trends/${storedMotion.itemId}/uploads/${storedMotion.mediaId}.${storedMotion.ext}`
    : uploadedAsset?.kind === "video" && assetPath
      ? `/api${assetPath}`
      : null;
  return {
    asset_url: assetPath ? `/api${assetPath}` : null,
    asset_kind: uploadedAsset?.kind ?? null,
    motionUrl,
  };
}

// biome-ignore lint/suspicious/noExplicitAny: DB rows come from many differently shaped queries.
function mapAuthor(r: any) {
  return r.submitted_by && r.author_profile_public === true && r.author_disabled !== true
    ? {
        id: r.submitted_by,
        displayName: r.submitted_by_name?.trim() || "Awesomic creator",
        handle: null,
        avatarUrl: r.author_avatar_url ?? null,
        profileUrl: `/u/${r.submitted_by}`,
      }
    : null;
}

/**
 * Whether `POST /trends/:id/clone` has something to copy: a free trend that is
 * not an uploaded image/video, with either a ready active frozen copy or a
 * legacy run source. A share-link trend without a frozen copy is refused by
 * Clone ("hasn't finished processing yet"), so it is not offered either.
 */
// biome-ignore lint/suspicious/noExplicitAny: DB rows come from many differently shaped queries.
function isRemixable(r: any, hasUploadedMedia: boolean): boolean {
  if (r.access_type !== "free" || hasUploadedMedia) return false;
  // A mutation's `RETURNING *` row carries no publish join; only a ready copy
  // is ever activated, so the active pointer stands in for it there.
  const activeCopyReady = Object.hasOwn(r, "active_copy_ready") ? r.active_copy_ready === true : !!r.active_publish_id;
  if (activeCopyReady) return true;
  return resolvePreviewSource({ runId: r.run_id, submittedUrl: r.submitted_url })?.kind === "run";
}

/**
 * Only these story metadata keys reach a public card. Everything else an
 * admin or submitter stored in `metadata` stays on the managed shape.
 */
const PUBLIC_METADATA_KEYS = ["description", "summary"] as const;

// biome-ignore lint/suspicious/noExplicitAny: DB rows come from many differently shaped queries.
function publicMetadata(raw: any): Record<string, unknown> | null {
  const metadata = readGalleryMetadataJsonb(raw);
  if (!metadata) return null;
  const out: Record<string, unknown> = {};
  for (const key of PUBLIC_METADATA_KEYS) {
    if (Object.hasOwn(metadata, key)) out[key] = metadata[key];
  }
  return out;
}

/**
 * A public trend card: exactly these keys and no others. Anything that names
 * or links to the trend's real files stays server-side; Remix copies them
 * into the viewer's own project on the server.
 */
// biome-ignore lint/suspicious/noExplicitAny: DB rows come from many differently shaped queries.
export function mapPublicItemRow(r: any) {
  const media = mapMediaFields(r);
  return {
    id: r.id,
    title: r.title,
    category: r.category,
    thumbnailUrl: r.thumbnail_url,
    motionUrl: media.motionUrl,
    asset_url: media.asset_url,
    asset_kind: media.asset_kind,
    ...projectGalleryCoverFields(r),
    tags: readGalleryTagsJsonb(r.tags),
    metadata: publicMetadata(r.metadata),
    // Catalog ids; same string-list JSONB shape as tags.
    models: readGalleryTagsJsonb(r.models),
    accessType: r.access_type,
    sortOrder: r.sort_order,
    createdAt: r.created_at,
    like_count: Number(r.like_count ?? 0),
    liked_by_me: r.liked_by_me === true,
    copy_count: Number(r.copy_count ?? 0),
    submitted_by_viewer: r.submitted_by_viewer === true,
    author: mapAuthor(r),
    authorPrivate: r.author_profile_public === false || r.author_disabled === true,
    remixable: isRemixable(r, media.asset_url !== null),
  };
}

/**
 * The full item for its submitter (`/me/submissions*`) and admins
 * (`/admin/gallery*`): the public card plus provenance, review state and the
 * frozen-copy pointer. Never served on a public route.
 */
// biome-ignore lint/suspicious/noExplicitAny: DB rows come from many differently shaped queries.
export function mapManagedItemRow(r: any) {
  const adminCover = Object.hasOwn(r, "latest_cover_render_id") ? projectAdminGalleryCoverFields(r) : null;
  return {
    ...mapPublicItemRow(r),
    metadata: readGalleryMetadataJsonb(r.metadata),
    isPublished: r.is_published,
    status: r.status,
    runId: r.run_id,
    submittedUrl: r.submitted_url,
    submittedBy: r.submitted_by,
    submittedByName: r.submitted_by_name,
    submittedByEmail: r.submitted_by_email,
    reviewedBy: r.reviewed_by,
    reviewedByName: r.reviewed_by_name,
    reviewedAt: r.reviewed_at,
    addedBy: r.added_by,
    updatedAt: r.updated_at,
    activePublishId: r.active_publish_id ?? null,
    unrecoverableReason: r.unrecoverable_reason ?? null,
    ...(adminCover ?? {}),
  };
}
