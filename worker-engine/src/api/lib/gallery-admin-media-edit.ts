/**
 * The media half of an admin Trends edit (PATCH /admin/gallery/:id), run on the
 * row the route has already locked inside its transaction. It rejects a still
 * that names another trend's upload or a file that is gone, retires this trend's
 * own uploads the edit leaves unreferenced, and decides what the still becomes.
 * The route keeps the transaction, the row lock, and the UPDATE it builds.
 */
import type { PoolClient } from "pg";
import { ValidationError } from "@/shared/index.ts";
import { getStorageDriver } from "@/storage/index.ts";
import { claimStorageCleanupPath } from "@/video-studio/video-storage-cleanup.ts";
import {
  enqueueGalleryUploadRetirement,
  type GalleryStorage,
  galleryUploadStorageKey,
  type OwnedMediaRow,
  ownAutoPoster,
  parseGalleryUploadUrl,
} from "../routes/gallery-upload.ts";

/** What the admin edit writes to `thumbnail_url`. */
export type AdminStillUpdate = { kind: "clear" } | { kind: "set"; url: string | null } | { kind: "keep" };

export interface AdminMediaEditInput {
  /** The locked gallery row before the edit. */
  current: OwnedMediaRow & { id: string };
  /** `undefined` when the edit leaves the source alone. */
  nextSubmittedUrl: string | null | undefined;
  /** `undefined` when the edit leaves the still alone. */
  nextThumbnailUrl: string | null | undefined;
  /** Defaults to the configured storage driver, resolved only when an upload must be checked. */
  storage?: Pick<GalleryStorage, "head">;
}

/** The canonical `/trends/{item}/uploads/{media}.{ext}` spelling of an upload URL, or null when it is not one. */
function canonicalUploadUrl(url: string | null | undefined): string | null {
  const asset = parseGalleryUploadUrl(url);
  return asset ? `/trends/${asset.itemId}/uploads/${asset.mediaId}.${asset.ext}` : null;
}

/** Storage key of an upload URL; upload URLs are case-insensitive, so two spellings can share one key. */
function uploadKey(url: string | null | undefined): string | null {
  const asset = parseGalleryUploadUrl(url);
  return asset ? galleryUploadStorageKey(asset) : null;
}

export async function planAdminMediaEdit(
  client: Pick<PoolClient, "query">,
  { current, nextSubmittedUrl, nextThumbnailUrl, storage }: AdminMediaEditInput,
): Promise<AdminStillUpdate> {
  const sourceChanged = nextSubmittedUrl !== undefined && current.submitted_url !== nextSubmittedUrl;
  const thumbnailChanged = nextThumbnailUrl !== undefined && current.thumbnail_url !== nextThumbnailUrl;
  // A still may be an upload only when it is this trend's own file: another
  // trend's upload would outlive that trend's cleanup through this row.
  const nextStillAsset = thumbnailChanged ? parseGalleryUploadUrl(nextThumbnailUrl) : null;
  if (nextStillAsset && nextStillAsset.itemId !== current.id.toLowerCase()) {
    throw new ValidationError("thumbnail_url must be one of this trend's own uploads", {
      thumbnail_url: "foreign_upload",
    });
  }
  // A URL pointed back at an existing upload (restoring an original inside
  // the optimizer's rollback window) must win against its pending cleanup.
  for (const nextUrl of [sourceChanged ? nextSubmittedUrl : null, thumbnailChanged ? nextThumbnailUrl : null]) {
    const key = uploadKey(nextUrl);
    if (!key) continue;
    await claimStorageCleanupPath(client, key);
    // Under the lock the drain can no longer delete it, but it may already
    // have: never commit a URL to bytes that are gone.
    if (!(await (storage ?? getStorageDriver()).head(key))) {
      throw new ValidationError("That upload no longer exists", { thumbnail_url: "missing_upload" });
    }
  }
  // A poster frame shows the old clip, and an uploaded image trend's still IS
  // its source file, so a source change drops either like the owner path does.
  const autoPoster = ownAutoPoster(current, current.id);
  const currentStillKey = uploadKey(current.thumbnail_url);
  const stillIsSource =
    current.thumbnail_url !== null &&
    (current.thumbnail_url === current.submitted_url ||
      (currentStillKey !== null && currentStillKey === uploadKey(current.submitted_url)));
  const posterCleared = sourceChanged && !thumbnailChanged && (autoPoster !== null || stillIsSource);
  // Retire any of this trend's own uploads the edit leaves unreferenced: the
  // old source, and the old still whether generated or author-uploaded.
  const stillReplaced = thumbnailChanged || posterCleared;
  // Compare by storage key: a file still referenced must never be queued.
  const kept = new Set(
    [
      sourceChanged ? nextSubmittedUrl : current.submitted_url,
      posterCleared ? null : thumbnailChanged ? nextThumbnailUrl : current.thumbnail_url,
      current.motion_url,
    ].map(uploadKey),
  );
  const queued = new Set<string>();
  for (const oldUrl of [sourceChanged ? current.submitted_url : null, stillReplaced ? current.thumbnail_url : null]) {
    const asset = parseGalleryUploadUrl(oldUrl);
    const key = uploadKey(oldUrl);
    if (!oldUrl || !asset || !key || kept.has(key) || queued.has(key)) continue;
    if (asset.itemId !== current.id.toLowerCase()) continue;
    queued.add(key);
    await enqueueGalleryUploadRetirement(client, oldUrl);
  }
  if (posterCleared) return { kind: "clear" };
  // `thumbnailChanged` implies the caller sent a still (`nextThumbnailUrl !== undefined`).
  // An upload still is stored in its canonical lowercase spelling, the one the
  // storage cleanup's reference check reads.
  if (thumbnailChanged) return { kind: "set", url: canonicalUploadUrl(nextThumbnailUrl) ?? nextThumbnailUrl ?? null };
  return { kind: "keep" };
}
