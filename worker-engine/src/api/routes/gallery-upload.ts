import { randomUUID } from "node:crypto";
import { listGalleryCategories, readGalleryCategory } from "@/api/lib/gallery-categories.ts";
import { parseByteRange } from "@/api/lib/http-range.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse } from "@/api/utils.ts";
import { accountWriteEligibleUserSql } from "@/db/account-write-eligibility.ts";
import type { PgPool } from "@/db/pool.ts";
import { tryConvertGalleryImageToWebp } from "@/gallery-media/image-optimizer.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import { sniffUploadMimeCandidates } from "@/video-studio/upload-media-types.ts";
import { enqueueStorageCleanup, lockStorageCleanupPath } from "@/video-studio/video-storage-cleanup.ts";

export const GALLERY_IMAGE_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
export const GALLERY_VIDEO_UPLOAD_MAX_BYTES = 100 * 1024 * 1024;
const GALLERY_UPLOAD_MIME: Readonly<Record<string, { ext: string; kind: "image" | "video"; maxBytes: number }>> = {
  "image/jpeg": { ext: "jpg", kind: "image", maxBytes: GALLERY_IMAGE_UPLOAD_MAX_BYTES },
  "image/png": { ext: "png", kind: "image", maxBytes: GALLERY_IMAGE_UPLOAD_MAX_BYTES },
  "image/gif": { ext: "gif", kind: "image", maxBytes: GALLERY_IMAGE_UPLOAD_MAX_BYTES },
  "image/webp": { ext: "webp", kind: "image", maxBytes: GALLERY_IMAGE_UPLOAD_MAX_BYTES },
  "video/mp4": { ext: "mp4", kind: "video", maxBytes: GALLERY_VIDEO_UPLOAD_MAX_BYTES },
  "video/webm": { ext: "webm", kind: "video", maxBytes: GALLERY_VIDEO_UPLOAD_MAX_BYTES },
  "video/quicktime": { ext: "mov", kind: "video", maxBytes: GALLERY_VIDEO_UPLOAD_MAX_BYTES },
};
const GALLERY_UPLOAD_EXT: Readonly<Record<string, { mime: string; kind: "image" | "video" }>> = Object.fromEntries(
  Object.entries(GALLERY_UPLOAD_MIME).map(([mime, value]) => [value.ext, { mime, kind: value.kind }]),
);
/** The allowlisted upload type a lowercase extension names (no SVG, no HTML). */
export function galleryUploadTypeForExt(ext: string): { mime: string; kind: "image" | "video" } | null {
  return Object.hasOwn(GALLERY_UPLOAD_EXT, ext) ? (GALLERY_UPLOAD_EXT[ext] ?? null) : null;
}

/** The allowlisted upload limits for a declared MIME type, or null for anything else. */
export function galleryUploadTypeForMime(
  mime: string,
): { ext: string; kind: "image" | "video"; maxBytes: number } | null {
  return Object.hasOwn(GALLERY_UPLOAD_MIME, mime) ? (GALLERY_UPLOAD_MIME[mime] ?? null) : null;
}
const GALLERY_UPLOAD_URL =
  /^\/trends\/([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/uploads\/([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.([a-z0-9]+)$/i;
const GALLERY_UPLOAD_STORAGE_PREFIX = "gallery/trends/";
const log = createLogger("gallery-upload");
export type GalleryStorage = Pick<StorageDriver, "put" | "getStream" | "head" | "delete">;

export function parseGalleryUploadUrl(
  raw: string | null | undefined,
): { itemId: string; mediaId: string; ext: string; mime: string; kind: "image" | "video" } | null {
  if (typeof raw !== "string") return null;
  const match = raw.match(GALLERY_UPLOAD_URL);
  if (!match) return null;
  const itemId = match[1];
  const mediaId = match[2];
  const rawExt = match[3];
  if (!itemId || !mediaId || !rawExt) return null;
  const ext = rawExt.toLowerCase();
  const metadata = GALLERY_UPLOAD_EXT[ext];
  return metadata ? { itemId: itemId.toLowerCase(), mediaId: mediaId.toLowerCase(), ext, ...metadata } : null;
}

/**
 * Every write path stores a new upload under a fresh random mediaId and never
 * rewrites an existing key (replacements get a new key and retire the old one),
 * so a published URL always names the same bytes. It is still not cached
 * forever: moderation can unpublish a trend, and a takedown must reach shared
 * caches within a day. Browsers revalidate cheaply with the strong ETag (304).
 */
export const GALLERY_UPLOAD_PUBLIC_CACHE_CONTROL = "public, max-age=86400, stale-while-revalidate=604800";

/** Strong validator from the storage driver's SHA-256 content digest; none when the driver has no digest. */
export function galleryUploadEtag(digest: string | null | undefined): string | null {
  return typeof digest === "string" && /^[0-9a-f]{64}$/i.test(digest) ? `"sha256-${digest.toLowerCase()}"` : null;
}

/** RFC 9110 If-None-Match for GET/HEAD: `*` or any listed tag, compared weakly. */
export function ifNoneMatchHits(raw: string | null, etag: string): boolean {
  if (!raw) return false;
  if (raw.trim() === "*") return true;
  return raw.split(",").some((candidate) => candidate.trim().replace(/^W\//, "") === etag);
}

function separateUploadedCover(
  thumbnailUrl: string | null | undefined,
  submittedUrl: string | null | undefined,
): string | null {
  if (!thumbnailUrl || thumbnailUrl === submittedUrl) return null;
  return parseGalleryUploadUrl(thumbnailUrl)?.kind === "image" ? thumbnailUrl : null;
}

export interface OwnedMediaRow {
  submitted_url: string | null;
  thumbnail_url: string | null;
  motion_url: string | null;
  thumbnail_auto_poster: boolean;
}

type GalleryUploadAsset = NonNullable<ReturnType<typeof parseGalleryUploadUrl>>;

/** Lock the owner's row for the rest of the transaction; every keep/retire decision reads this. */
async function lockOwnedMediaRow(
  client: Pick<import("pg").PoolClient, "query">,
  id: string,
  userId: string,
  requestedId: string,
): Promise<OwnedMediaRow> {
  const locked = await client.query<OwnedMediaRow>(
    `SELECT submitted_url, thumbnail_url, motion_url, thumbnail_auto_poster
       FROM gallery_items WHERE id = $1 AND submitted_by = $2
       FOR UPDATE`,
    [id, userId],
  );
  const row = locked.rows[0];
  if (!row) throw new NotFoundError("Submission", requestedId);
  return row;
}

/** The poster frame the media worker generated as this case's still, if that is what it shows. */
export function ownAutoPoster(row: OwnedMediaRow, itemId: string): GalleryUploadAsset | null {
  if (!row.thumbnail_auto_poster || row.thumbnail_url === row.submitted_url) return null;
  const asset = parseGalleryUploadUrl(row.thumbnail_url);
  return asset?.itemId === itemId ? asset : null;
}

/**
 * Replacing the submitted file keeps an author's own cover (or the old still
 * when a clip is added) and retires the old file. A generated poster is never
 * kept: it shows the old clip, so it is retired and the new clip gets its own.
 */
function planUploadedAssetReplacement(
  row: OwnedMediaRow,
  itemId: string,
  kind: "image" | "video",
): { keptCover: string | null; retired: GalleryUploadAsset[] } {
  const oldAsset = parseGalleryUploadUrl(row.submitted_url);
  const autoPoster = ownAutoPoster(row, itemId);
  const keptCover = autoPoster
    ? null
    : (separateUploadedCover(row.thumbnail_url, row.submitted_url) ??
      (kind === "video" && oldAsset?.kind === "image" ? row.submitted_url : null));
  const retired = [keptCover === row.submitted_url ? null : oldAsset, autoPoster];
  return { keptCover, retired: retired.filter((asset): asset is GalleryUploadAsset => asset !== null) };
}

export function galleryUploadStorageKey(asset: { itemId: string; mediaId: string; ext: string }): string {
  return `${GALLERY_UPLOAD_STORAGE_PREFIX}${asset.itemId}/${asset.mediaId}.${asset.ext}`;
}

export function decodeUploadHeader(raw: string | null, field: string, maxLength: number): string {
  if (!raw) throw new ValidationError(`${field} is required`, { [field]: "required" });
  let value: string;
  try {
    value = decodeURIComponent(raw);
  } catch {
    throw new ValidationError(`${field} is invalid`, { [field]: "invalid" });
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > maxLength ||
    [...trimmed].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  ) {
    throw new ValidationError(`${field} is invalid`, { [field]: "invalid" });
  }
  return trimmed;
}

export function uploadHeaders(req: Request): {
  mime: string;
  fileName: string;
  metadata: { ext: string; kind: "image" | "video"; maxBytes: number };
} {
  const fileName = decodeUploadHeader(req.headers.get("X-File-Name"), "file_name", 255);
  const dot = fileName.lastIndexOf(".");
  const ext = dot >= 0 ? fileName.slice(dot + 1).toLowerCase() : "";
  let mime = (req.headers.get("Content-Type")?.split(";", 1)[0] ?? "").trim().toLowerCase();
  if (!mime && ext) mime = GALLERY_UPLOAD_EXT[ext]?.mime ?? "";
  const metadata = GALLERY_UPLOAD_MIME[mime];
  if (!metadata) throw new ValidationError("Unsupported image or video type", { content_type: "unsupported" });
  if (ext && ext !== metadata.ext && !(mime === "image/jpeg" && ext === "jpeg")) {
    throw new ValidationError("File extension does not match its media type", { file_name: "extension_mismatch" });
  }
  return { mime, fileName, metadata };
}

export function declaredUploadLength(req: Request): number | null {
  const raw = req.headers.get("Content-Length");
  if (!raw) return null;
  const length = Number(raw);
  if (!Number.isSafeInteger(length) || length <= 0)
    throw new ValidationError("Content-Length must be a positive integer", { content_length: "invalid" });
  return length;
}

export async function verifyGalleryUpload(
  storage: GalleryStorage,
  key: string,
  mime: string,
  maxBytes: number,
): Promise<number> {
  const head = await storage.head(key);
  if (!head || head.size <= 0) throw new ValidationError("Uploaded media is empty", { size: "empty" });
  if (head.size > maxBytes) throw new ValidationError("Uploaded media is too large", { size: "too_large" });
  const reader = (await storage.getStream(key, { start: 0, end: 31 })).getReader();
  const bytes: number[] = [];
  try {
    while (bytes.length < 32) {
      const next = await reader.read();
      if (next.done) break;
      if (next.value) bytes.push(...next.value.slice(0, 32 - bytes.length));
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (!sniffUploadMimeCandidates(new Uint8Array(bytes)).includes(mime))
    throw new ValidationError("Uploaded media bytes do not match its declared type", {
      content_type: "signature_mismatch",
    });
  return head.size;
}

type GalleryItemMapper = (row: Record<string, unknown>) => Record<string, unknown>;

interface GalleryUploadHandlerDeps {
  pool: PgPool;
  storage?: GalleryStorage;
  mapItemRow: GalleryItemMapper;
}

export function isStorageSizeOverflow(error: unknown): boolean {
  return (
    (error instanceof Error && /upload exceeds declared size_bytes/.test(error.message)) ||
    (error instanceof ValidationError && error.fields.size === "too_large")
  );
}

export async function deleteOrEnqueueOrphan(
  pool: Pick<PgPool, "query">,
  storage: GalleryStorage,
  key: string,
): Promise<void> {
  try {
    await storage.delete(key);
  } catch {
    await enqueueStorageCleanup(pool, [key]);
  }
}

export async function readStoredBytes(storage: GalleryStorage, key: string, size: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(await new Response(await storage.getStream(key)).arrayBuffer());
  if (bytes.byteLength !== size) throw new Error("stored upload changed size while being read");
  return bytes;
}

export interface StoredGalleryUpload {
  key: string;
  assetPath: string;
  /** Still the author's original bytes, so the background media worker should make a web copy. */
  optimizeLater: boolean;
}

/**
 * Queue a stored upload for the background web copy (migration 354). Runs in the
 * caller's transaction with the URL write, so a rolled-back write queues nothing
 * and a committed one is never forgotten. Enqueueing the same file twice is a no-op.
 */
export async function enqueueGalleryMediaOptimization(
  client: Pick<import("pg").PoolClient, "query">,
  itemId: string,
  column: "thumbnail_url" | "submitted_url" | "motion_url",
  sourceUrl: string,
): Promise<void> {
  await client.query(
    `INSERT INTO gallery_media_optimize_jobs (gallery_item_id, media_column, source_url)
     VALUES ($1, $2, $3)
     ON CONFLICT (gallery_item_id, media_column, source_url) DO NOTHING`,
    [itemId, column, sourceUrl],
  );
}

/**
 * Stream one upload to a fresh, never-reused key and verify its size and
 * signature. A still is then re-encoded to a smaller WebP under another fresh
 * key; any conversion or storage failure keeps the verified original, which is
 * exactly what was served before. On a verification failure every key this
 * call wrote is removed before the error propagates.
 */
export async function putVerifiedUpload(
  pool: PgPool,
  driver: GalleryStorage,
  body: ReadableStream,
  args: {
    itemId: string;
    mime: string;
    metadata: { ext: string; kind: "image" | "video"; maxBytes: number };
    declaredLength: number | null;
    /** Where a new file is stored and the URL it is served at; the trend upload grammar by default. */
    paths?: { storageKey(mediaId: string, ext: string): string; assetPath(mediaId: string, ext: string): string };
  },
  convertImage: typeof tryConvertGalleryImageToWebp = tryConvertGalleryImageToWebp,
): Promise<StoredGalleryUpload> {
  const { itemId, mime, metadata, declaredLength } = args;
  const paths = args.paths ?? {
    storageKey: (mediaId: string, ext: string) => galleryUploadStorageKey({ itemId, mediaId, ext }),
    assetPath: (mediaId: string, ext: string) => `/trends/${itemId}/uploads/${mediaId}.${ext}`,
  };
  const mediaId = randomUUID();
  const key = paths.storageKey(mediaId, metadata.ext);
  let size: number;
  try {
    await driver.put(key, body, { contentType: mime, sizeBytes: declaredLength ?? metadata.maxBytes });
    size = await verifyGalleryUpload(driver, key, mime, metadata.maxBytes);
    if (declaredLength !== null && declaredLength !== size) {
      throw new ValidationError("Content-Length does not match uploaded media", { content_length: "mismatch" });
    }
  } catch (error) {
    await deleteOrEnqueueOrphan(pool, driver, key);
    throw error;
  }
  // A GIF keeps its animation only as the original, so it is never queued for a web copy.
  const original = {
    key,
    assetPath: paths.assetPath(mediaId, metadata.ext),
    optimizeLater: metadata.ext !== "gif",
  };
  if (metadata.kind !== "image") return original;

  const attempt = await readStoredBytes(driver, key, size)
    .then((bytes) => convertImage(bytes, mime))
    .catch((error: unknown) => {
      log.warn("gallery image could not be read back for optimization; keeping the original", {
        error: error instanceof Error ? error.message : String(error),
      });
      return { ran: false } as const;
    });
  // Only a conversion that never ran (busy slots, unreadable bytes) is retried in
  // the background; one that ran and kept the original would only repeat itself.
  if (!attempt.ran) return original;
  const webp = attempt.webp;
  if (!webp) return { ...original, optimizeLater: false };
  const webpMediaId = randomUUID();
  const webpKey = paths.storageKey(webpMediaId, "webp");
  try {
    await driver.put(webpKey, new Blob([webp]).stream(), {
      contentType: "image/webp",
      sizeBytes: webp.byteLength,
    });
  } catch (error) {
    log.warn("optimized gallery image could not be stored; keeping the original", {
      error: error instanceof Error ? error.message : String(error),
    });
    await deleteOrEnqueueOrphan(pool, driver, webpKey);
    return original;
  }
  await deleteOrEnqueueOrphan(pool, driver, key);
  return { key: webpKey, assetPath: paths.assetPath(webpMediaId, "webp"), optimizeLater: false };
}

/**
 * An owner change to reviewed content (a new cover or clip, or new text) sends
 * the case back to moderation and takes it off the public catalog. The frozen
 * copy moves to previous_publish_id; approval re-activates the latest ready one.
 */
export const GALLERY_RETURN_TO_REVIEW_SQL =
  "status = 'pending', is_published = FALSE, reviewed_by = NULL, reviewed_at = NULL, " +
  "previous_publish_id = active_publish_id, active_publish_id = NULL";

/** Serialize retirement with the cleanup worker and commit the intent with the caller's row mutation. */
export async function enqueueGalleryUploadRetirement(
  client: Pick<import("pg").PoolClient, "query">,
  submittedUrl: string | null | undefined,
): Promise<void> {
  const asset = parseGalleryUploadUrl(submittedUrl);
  if (!asset) return;
  const key = galleryUploadStorageKey(asset);
  await lockStorageCleanupPath(client, key);
  await enqueueStorageCleanup(client, [key]);
}

/**
 * Retire every uploaded file a deleted case owns: the source, still, and clip.
 * One file can fill two slots (an image is its own still), so each is queued
 * once, and a path under another case's id is never touched.
 */
export async function enqueueGalleryItemUploadsRetirement(
  client: Pick<import("pg").PoolClient, "query">,
  itemId: string,
  urls: ReadonlyArray<string | null | undefined>,
): Promise<void> {
  for (const url of new Set(urls)) {
    if (parseGalleryUploadUrl(url)?.itemId === itemId) await enqueueGalleryUploadRetirement(client, url);
  }
}

/**
 * Stream one stored upload the caller already authorized: ETag/304, a single
 * byte range (206/416), HEAD without a body, and `nosniff` so the declared
 * allowlisted type is the only one a browser uses. Null when the file is gone.
 */
export async function serveStoredGalleryAsset(
  req: Request,
  driver: GalleryStorage,
  key: string,
  options: { mime: string; cacheControl: string },
): Promise<Response | null> {
  const head = await driver.head(key);
  if (!head) return null;
  const rangeHeader = req.headers.get("Range");
  let status = 200;
  let stream: ReadableStream | null = null;
  const headers = new Headers({
    "Accept-Ranges": "bytes",
    "Cache-Control": options.cacheControl,
    "Content-Length": String(head.size),
    "Content-Type": options.mime,
    "X-Content-Type-Options": "nosniff",
  });
  const etag = galleryUploadEtag(head.etag);
  if (etag) {
    headers.set("ETag", etag);
    if (ifNoneMatchHits(req.headers.get("If-None-Match"), etag)) {
      headers.delete("Content-Length");
      return new Response(null, { status: 304, headers });
    }
  }
  if (rangeHeader) {
    const range = parseByteRange(rangeHeader, head.size);
    if (!range) {
      headers.set("Content-Range", `bytes */${head.size}`);
      headers.delete("Content-Length");
      return new Response(null, { status: 416, headers });
    }
    const { start, end } = range;
    status = 206;
    headers.set("Content-Range", `bytes ${start}-${end}/${head.size}`);
    headers.set("Content-Length", String(end - start + 1));
    stream = req.method === "HEAD" ? null : await driver.getStream(key, { start, end });
  } else if (req.method !== "HEAD") {
    stream = await driver.getStream(key);
  }
  return new Response(stream, { status, headers });
}

/**
 * Owns the authenticated upload, owner replacement, and public/private media
 * serving flow. The gallery route composes these handlers so its existing
 * moderation and clone responsibilities stay separate from blob lifecycle.
 */
export function createGalleryUploadHandlers({ pool, storage, mapItemRow }: GalleryUploadHandlerDeps) {
  const resolveStorage = (): GalleryStorage => storage ?? getStorageDriver();

  async function handleUploadAsset(req: Request, ctx: AuthContext): Promise<Response> {
    if (!ctx.userId) throw new ForbiddenError("Authentication required");
    const { mime, metadata } = uploadHeaders(req);
    const declaredLength = declaredUploadLength(req);
    if (declaredLength !== null && declaredLength > metadata.maxBytes) {
      return jsonResponse({ error: "payload_too_large", max_bytes: metadata.maxBytes }, 413);
    }
    if (!req.body) throw new ValidationError("Request body required");
    const title = decodeUploadHeader(req.headers.get("X-Trend-Title"), "title", 160);
    const category = readGalleryCategory(
      decodeUploadHeader(req.headers.get("X-Trend-Category"), "category", 80),
      await listGalleryCategories(pool),
    );
    const id = randomUUID();
    const driver = resolveStorage();
    let stored: StoredGalleryUpload | null = null;
    try {
      stored = await putVerifiedUpload(pool, driver, req.body, { itemId: id, mime, metadata, declaredLength });
      const { assetPath, optimizeLater } = stored;

      const client = await pool.connect();
      let result: { rows: Record<string, unknown>[] } = { rows: [] };
      try {
        await client.query("BEGIN");
        const eligible = await client.query(accountWriteEligibleUserSql("$1", "update"), [ctx.userId]);
        if (!eligible.rows[0]) throw new ForbiddenError("Account is not eligible for uploads");
        result = await client.query(
          `INSERT INTO gallery_items
             (id, title, category, thumbnail_url, submitted_url, submitted_by, status, is_published)
           VALUES ($1, $2, $3, $4, $5, $6, 'pending', FALSE)
           RETURNING *`,
          [id, title, category, metadata.kind === "image" ? assetPath : null, assetPath, ctx.userId],
        );
        if (optimizeLater) {
          await enqueueGalleryMediaOptimization(
            client,
            id,
            metadata.kind === "image" ? "thumbnail_url" : "submitted_url",
            assetPath,
          );
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      return jsonResponse({ item: mapItemRow(result.rows[0] ?? {}), message: "Submitted! Pending admin review." }, 201);
    } catch (error) {
      if (stored) await deleteOrEnqueueOrphan(pool, driver, stored.key);
      if (isStorageSizeOverflow(error)) {
        return jsonResponse({ error: "payload_too_large", max_bytes: metadata.maxBytes }, 413);
      }
      throw error;
    }
  }

  async function handleReplaceUploadedAsset(req: Request, ctx: AuthContext, itemId: string): Promise<Response> {
    if (!ctx.userId) throw new ForbiddenError("Authentication required");
    const existingResult = await pool.query<{
      id: string;
      category: string;
      submitted_url: string | null;
      thumbnail_url: string | null;
      submitted_by: string | null;
    }>(
      `SELECT id, category, submitted_url, thumbnail_url, submitted_by
         FROM gallery_items WHERE id = $1 AND submitted_by = $2`,
      [itemId, ctx.userId],
    );
    const existing = existingResult.rows[0];
    if (!existing) throw new NotFoundError("Submission", itemId);

    const { mime, metadata } = uploadHeaders(req);
    const title = decodeUploadHeader(req.headers.get("X-Trend-Title"), "title", 160);
    const categoryHeader = decodeUploadHeader(req.headers.get("X-Trend-Category"), "category", 80);
    const categories = await listGalleryCategories(pool);
    const category = categories.includes(categoryHeader)
      ? categoryHeader
      : categoryHeader === existing.category
        ? existing.category
        : readGalleryCategory(categoryHeader, categories);
    const declaredLength = declaredUploadLength(req);
    if (declaredLength !== null && declaredLength > metadata.maxBytes) {
      return jsonResponse({ error: "payload_too_large", max_bytes: metadata.maxBytes }, 413);
    }
    if (!req.body) throw new ValidationError("Request body required");

    const driver = resolveStorage();
    let stored: StoredGalleryUpload | null = null;
    try {
      stored = await putVerifiedUpload(pool, driver, req.body, { itemId: existing.id, mime, metadata, declaredLength });
      const { key, assetPath, optimizeLater } = stored;

      const client = await pool.connect();
      let result: { rows: Record<string, unknown>[] } = { rows: [] };
      try {
        await client.query("BEGIN");
        const eligible = await client.query(accountWriteEligibleUserSql("$1", "update"), [ctx.userId]);
        if (!eligible.rows[0]) throw new ForbiddenError("Account is not eligible for uploads");
        // Decide what to keep and retire from the locked row, not the pre-upload
        // read: a concurrent replace that landed during the upload must not leak.
        const current = await lockOwnedMediaRow(client, existing.id, ctx.userId, itemId);
        const { keptCover, retired } = planUploadedAssetReplacement(current, existing.id, metadata.kind);
        const retiredKeys = retired.map(galleryUploadStorageKey).filter((oldKey) => oldKey !== key);
        for (const oldKey of retiredKeys) await lockStorageCleanupPath(client, oldKey);
        result = await client.query(
          `UPDATE gallery_items
              SET title = $1, category = $2, thumbnail_url = $3, submitted_url = $4, run_id = NULL,
                  thumbnail_auto_poster = FALSE,
                  status = 'pending', is_published = FALSE, reviewed_by = NULL, reviewed_at = NULL,
                  previous_publish_id = active_publish_id, active_publish_id = NULL,
                  active_cover_render_id = NULL
            WHERE id = $5 AND submitted_by = $6
            RETURNING *`,
          [title, category, metadata.kind === "image" ? assetPath : keptCover, assetPath, existing.id, ctx.userId],
        );
        if (!result.rows[0]) throw new NotFoundError("Submission", itemId);
        if (retiredKeys.length > 0) await enqueueStorageCleanup(client, retiredKeys);
        if (optimizeLater) {
          await enqueueGalleryMediaOptimization(
            client,
            existing.id,
            metadata.kind === "image" ? "thumbnail_url" : "submitted_url",
            assetPath,
          );
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      return jsonResponse({ item: mapItemRow(result.rows[0] ?? {}) });
    } catch (error) {
      if (stored) await deleteOrEnqueueOrphan(pool, driver, stored.key);
      if (isStorageSizeOverflow(error)) {
        return jsonResponse({ error: "payload_too_large", max_bytes: metadata.maxBytes }, 413);
      }
      throw error;
    }
  }

  async function handleReplaceSubmissionCoverSlot(
    req: Request,
    ctx: AuthContext,
    itemId: string,
    slot: "still" | "motion",
  ): Promise<Response> {
    if (!ctx.userId) throw new ForbiddenError("Authentication required");
    const column = slot === "still" ? "thumbnail_url" : "motion_url";
    const existingResult = await pool.query<{ id: string }>(
      `SELECT id FROM gallery_items WHERE id = $1 AND submitted_by = $2`,
      [itemId, ctx.userId],
    );
    const existing = existingResult.rows[0];
    if (!existing) throw new NotFoundError("Submission", itemId);

    const { mime, metadata } = uploadHeaders(req);
    const expected = slot === "still" ? "image" : "video";
    if (metadata.kind !== expected) {
      throw new ValidationError(slot === "still" ? "A cover must be an image" : "A motion cover must be a video", {
        content_type: "unsupported",
      });
    }
    const declaredLength = declaredUploadLength(req);
    if (declaredLength !== null && declaredLength > metadata.maxBytes) {
      return jsonResponse({ error: "payload_too_large", max_bytes: metadata.maxBytes }, 413);
    }
    if (!req.body) throw new ValidationError("Request body required");

    const driver = resolveStorage();
    let stored: StoredGalleryUpload | null = null;
    try {
      stored = await putVerifiedUpload(pool, driver, req.body, { itemId: existing.id, mime, metadata, declaredLength });
      const { assetPath, optimizeLater } = stored;

      const client = await pool.connect();
      let result: { rows: Record<string, unknown>[] } = { rows: [] };
      try {
        await client.query("BEGIN");
        const eligible = await client.query(accountWriteEligibleUserSql("$1", "update"), [ctx.userId]);
        if (!eligible.rows[0]) throw new ForbiddenError("Account is not eligible for uploads");
        const current = await lockOwnedMediaRow(client, existing.id, ctx.userId, itemId);
        const previous = slot === "still" ? current.thumbnail_url : current.motion_url;
        const parsedPrevious = parseGalleryUploadUrl(previous && previous !== current.submitted_url ? previous : null);
        const oldCover = parsedPrevious?.itemId === existing.id ? parsedPrevious : null;
        // A new clip retires the poster frame made from the old one; its own job makes a new one.
        const autoPoster = slot === "motion" ? ownAutoPoster(current, existing.id) : null;
        const retiredKeys = [oldCover, autoPoster].flatMap((asset) => (asset ? [galleryUploadStorageKey(asset)] : []));
        for (const oldKey of retiredKeys) await lockStorageCleanupPath(client, oldKey);
        // An author's still is never an auto poster.
        const coverFlags =
          slot === "still"
            ? "thumbnail_auto_poster = FALSE, "
            : autoPoster
              ? "thumbnail_url = NULL, thumbnail_auto_poster = FALSE, "
              : "";
        result = await client.query(
          `UPDATE gallery_items
              SET ${column} = $1, ${coverFlags}${GALLERY_RETURN_TO_REVIEW_SQL}
            WHERE id = $2 AND submitted_by = $3
            RETURNING *`,
          [assetPath, existing.id, ctx.userId],
        );
        if (!result.rows[0]) throw new NotFoundError("Submission", itemId);
        if (retiredKeys.length > 0) await enqueueStorageCleanup(client, retiredKeys);
        if (optimizeLater) await enqueueGalleryMediaOptimization(client, existing.id, column, assetPath);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      return jsonResponse({ item: mapItemRow(result.rows[0] ?? {}) });
    } catch (error) {
      if (stored) await deleteOrEnqueueOrphan(pool, driver, stored.key);
      if (isStorageSizeOverflow(error)) {
        return jsonResponse({ error: "payload_too_large", max_bytes: metadata.maxBytes }, 413);
      }
      throw error;
    }
  }

  async function handleGetUploadedAsset(
    req: Request,
    ctx: AuthContext,
    itemId: string,
    assetName: string,
  ): Promise<Response> {
    const parsed = parseGalleryUploadUrl(`/trends/${itemId}/uploads/${assetName}`);
    if (!parsed || parsed.itemId !== itemId.toLowerCase()) {
      throw new NotFoundError("Gallery asset", assetName);
    }
    const assetPath = `/trends/${parsed.itemId}/uploads/${parsed.mediaId}.${parsed.ext}`;
    const result = await pool.query<{
      submitted_url: string | null;
      thumbnail_url: string | null;
      motion_url: string | null;
      submitted_by: string | null;
      status: string;
      is_published: boolean;
    }>(
      `SELECT submitted_url, thumbnail_url, motion_url, submitted_by, status, is_published
         FROM gallery_items WHERE id = $1`,
      [parsed.itemId],
    );
    const item = result.rows[0];
    if (!item || ![item.submitted_url, item.thumbnail_url, item.motion_url].includes(assetPath))
      throw new NotFoundError("Gallery asset", assetName);
    const published = item.status === "approved" && item.is_published;
    const owner = ctx.userId && (ctx.userId === item.submitted_by || ctx.userRole === "admin");
    if (!published && !owner) throw new NotFoundError("Gallery asset", assetName);

    const cacheControl = published ? GALLERY_UPLOAD_PUBLIC_CACHE_CONTROL : "private, no-store";
    const response = await serveStoredGalleryAsset(req, resolveStorage(), galleryUploadStorageKey(parsed), {
      mime: parsed.mime,
      cacheControl,
    });
    if (!response) throw new NotFoundError("Gallery asset", assetName);
    return response;
  }

  const handleReplaceSubmissionCover = (req: Request, ctx: AuthContext, itemId: string) =>
    handleReplaceSubmissionCoverSlot(req, ctx, itemId, "still");
  const handleReplaceSubmissionMotion = (req: Request, ctx: AuthContext, itemId: string) =>
    handleReplaceSubmissionCoverSlot(req, ctx, itemId, "motion");

  return {
    handleUploadAsset,
    handleReplaceSubmissionCover,
    handleReplaceSubmissionMotion,
    handleReplaceUploadedAsset,
    handleGetUploadedAsset,
  };
}
