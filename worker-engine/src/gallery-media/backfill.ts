import { randomUUID } from "node:crypto";
import {
  GALLERY_IMAGE_UPLOAD_MAX_BYTES,
  GALLERY_VIDEO_UPLOAD_MAX_BYTES,
  type GalleryStorage,
  galleryUploadStorageKey,
  parseGalleryUploadUrl,
  verifyGalleryUpload,
} from "@/api/routes/gallery-upload.ts";
import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";
import { enqueueStorageCleanup } from "@/video-studio/video-storage-cleanup.ts";
import { convertGalleryImageToWebp, GALLERY_IMAGE_MAX_WIDTH, isAnimatedStill } from "./image-optimizer.ts";
import {
  extractGalleryVideoPoster,
  type GalleryVideoTranscodeResult,
  transcodeGalleryVideo,
} from "./video-optimizer.ts";

const log = createLogger("gallery-media");

/** Every gallery_items column that can name an uploaded file (gallery-upload.ts write paths, migration 288). */
export const TREND_MEDIA_COLUMNS = ["thumbnail_url", "submitted_url", "motion_url"] as const;
export type TrendMediaColumn = (typeof TREND_MEDIA_COLUMNS)[number];

export interface TrendMediaRow {
  id: string;
  thumbnail_url: string | null;
  submitted_url: string | null;
  motion_url: string | null;
}

export interface TrendMediaCandidate {
  itemId: string;
  url: string;
  /** Every column of the row holding this exact URL; the swap moves them together. */
  columns: TrendMediaColumn[];
  mime: string;
  kind: "image" | "video";
  key: string;
}

export interface TrendMediaPlan {
  candidates: TrendMediaCandidate[];
  skipped: Array<{ itemId: string; url: string; reason: "animated_gif" }>;
}

/** Rows that reference at least one server-derived upload path; the plan does the exact parse. */
export const TREND_MEDIA_BACKFILL_SELECT_SQL = `SELECT id, thumbnail_url, submitted_url, motion_url
   FROM gallery_items
  WHERE (thumbnail_url LIKE '/trends/%/uploads/%' OR submitted_url LIKE '/trends/%/uploads/%'
         OR motion_url LIKE '/trends/%/uploads/%')
    AND ($1::uuid IS NULL OR id = $1::uuid)
  ORDER BY created_at, id
  LIMIT $2`;

/**
 * Pick the uploads to optimize. Only a URL that parses as this row's own
 * `/trends/{id}/uploads/{uuid}.{ext}` qualifies, so a link submission or a path
 * under another case's id is never read or rewritten. GIFs are skipped because
 * the still encoder would flatten their animation.
 */
export function planTrendMediaBackfill(rows: readonly TrendMediaRow[]): TrendMediaPlan {
  const plan: TrendMediaPlan = { candidates: [], skipped: [] };
  for (const row of rows) {
    const byUrl = new Map<string, TrendMediaCandidate>();
    for (const column of TREND_MEDIA_COLUMNS) {
      const url = row[column];
      const asset = parseGalleryUploadUrl(url);
      if (!url || !asset || asset.itemId !== row.id.toLowerCase()) continue;
      const existing = byUrl.get(url);
      if (existing) {
        existing.columns.push(column);
        continue;
      }
      if (asset.ext === "gif") {
        if (!plan.skipped.some((s) => s.itemId === row.id && s.url === url))
          plan.skipped.push({ itemId: row.id, url, reason: "animated_gif" });
        continue;
      }
      byUrl.set(url, {
        itemId: asset.itemId,
        url,
        columns: [column],
        mime: asset.mime,
        kind: asset.kind,
        key: galleryUploadStorageKey(asset),
      });
    }
    plan.candidates.push(...byUrl.values());
  }
  return plan;
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

/** Canvas width from a WebP header (lossy VP8, lossless VP8L, extended VP8X); null when unreadable. */
export function webpWidth(bytes: Uint8Array): number | null {
  if (bytes.length < 30 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WEBP") return null;
  const b = (i: number) => bytes[i] ?? 0;
  const chunk = ascii(bytes, 12, 4);
  if (chunk === "VP8X") return (b(24) | (b(25) << 8) | (b(26) << 16)) + 1;
  if (chunk === "VP8L" && b(20) === 0x2f) return (b(21) | ((b(22) & 0x3f) << 8)) + 1;
  if (chunk === "VP8 " && b(23) === 0x9d && b(24) === 0x01 && b(25) === 0x2a) return (b(26) | (b(27) << 8)) & 0x3fff;
  return null;
}

export type TrendMediaOutcomeStatus = "optimized" | "would_optimize" | "kept" | "cas_miss" | "failed";

export interface TrendMediaOutcome {
  itemId: string;
  url: string;
  columns: TrendMediaColumn[];
  status: TrendMediaOutcomeStatus;
  reason: string;
  beforeBytes: number | null;
  afterBytes: number | null;
  newUrl: string | null;
  /** The pre-optimization key; retired GALLERY_ORIGINAL_RETENTION_SECONDS after a swap (the rollback window). */
  originalKey: string;
}

export interface TrendMediaBackfillDeps {
  pool: Pick<PgPool, "connect" | "query">;
  storage: GalleryStorage;
  apply: boolean;
  optimizeImage?: (bytes: Uint8Array, mime: string) => Promise<Uint8Array<ArrayBuffer> | null>;
  optimizeVideo?: (
    bytes: Uint8Array,
    mime: string,
    options?: { signal?: AbortSignal },
  ) => Promise<GalleryVideoTranscodeResult>;
}

/** An original stays in storage this long after its swap so the swap can be rolled back. */
export const GALLERY_ORIGINAL_RETENTION_SECONDS = 24 * 60 * 60;

export type Optimized =
  | { bytes: Uint8Array<ArrayBuffer>; mime: string; ext: string; reason: string }
  | { keep: string }
  | { fail: string };

/** Kept reason for an animated PNG/WebP: the still encoder would flatten it. */
const KEPT_ANIMATED = "animated";
/** Kept reasons that mean "never optimizable": the original serves for good. */
export const UNSUPPORTED_KEEP_REASONS = new Set([KEPT_ANIMATED, "exceeds_limits"]);

/** Background work waits for an encoder slot; only the upload request path gives up when slots are busy. */
function convertInBackground(bytes: Uint8Array, mime: string) {
  return convertGalleryImageToWebp(bytes, mime, { waitForSlot: true });
}

/** The web copy of one upload (a trend's or a skill cover's), or why the original keeps serving. */
export async function optimizeGalleryMedia(
  candidate: Pick<TrendMediaCandidate, "kind" | "mime">,
  bytes: Uint8Array,
  deps: Pick<TrendMediaBackfillDeps, "optimizeImage" | "optimizeVideo">,
  signal?: AbortSignal,
): Promise<Optimized> {
  if (candidate.kind === "image") {
    if (candidate.mime === "image/webp") {
      const width = webpWidth(bytes);
      if (width !== null && width <= GALLERY_IMAGE_MAX_WIDTH) return { keep: "already_optimized" };
    }
    if (isAnimatedStill(bytes, candidate.mime)) return { keep: KEPT_ANIMATED };
    const webp = await (deps.optimizeImage ?? convertInBackground)(bytes, candidate.mime);
    return webp ? { bytes: webp, mime: "image/webp", ext: "webp", reason: "smaller" } : { keep: "not_smaller" };
  }
  const result = await (deps.optimizeVideo ?? transcodeGalleryVideo)(bytes, candidate.mime, { signal });
  if (result.kind === "optimized") return { bytes: result.bytes, mime: "video/mp4", ext: "mp4", reason: result.reason };
  return result.kind === "kept" ? { keep: result.reason } : { fail: result.reason };
}

async function readAll(storage: GalleryStorage, key: string): Promise<Uint8Array | null> {
  const head = await storage.head(key);
  if (!head) return null;
  const bytes = new Uint8Array(await new Response(await storage.getStream(key)).arrayBuffer());
  if (bytes.byteLength !== head.size) throw new Error("stored upload changed size while being read");
  return bytes;
}

async function discard(deps: Pick<TrendMediaBackfillDeps, "pool" | "storage">, key: string): Promise<void> {
  try {
    await deps.storage.delete(key);
  } catch {
    const client = await deps.pool.connect();
    try {
      await enqueueStorageCleanup(client, [key]);
    } finally {
      client.release();
    }
  }
}

/**
 * Swap every column still holding the old URL, or none: a concurrent owner edit
 * wins. The same transaction schedules the original for deletion after the
 * rollback window, so a swapped-out original never lingers unowned.
 */
async function compareAndSwap(
  deps: TrendMediaBackfillDeps,
  candidate: TrendMediaCandidate,
  newUrl: string,
): Promise<boolean> {
  const sets = candidate.columns.map((column) => `${column} = $3`).join(", ");
  const guards = candidate.columns.map((column) => `${column} = $2`).join(" AND ");
  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(`UPDATE gallery_items SET ${sets} WHERE id = $1 AND ${guards} RETURNING id`, [
      candidate.itemId,
      candidate.url,
      newUrl,
    ]);
    const swapped = (result.rowCount ?? 0) > 0;
    if (swapped) {
      await enqueueStorageCleanup(client, [candidate.key], { delaySeconds: GALLERY_ORIGINAL_RETENTION_SECONDS });
    }
    await client.query("COMMIT");
    return swapped;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** The file a row serves after one candidate ran: the optimized output, or the kept source. */
interface ServedMedia {
  bytes: Uint8Array;
  mime: string;
}

async function backfillOne(
  candidate: TrendMediaCandidate,
  deps: TrendMediaBackfillDeps,
  signal?: AbortSignal,
): Promise<{ outcome: TrendMediaOutcome; served: ServedMedia | null }> {
  const outcome: TrendMediaOutcome = {
    itemId: candidate.itemId,
    url: candidate.url,
    columns: candidate.columns,
    status: "failed",
    reason: "",
    beforeBytes: null,
    afterBytes: null,
    newUrl: null,
    originalKey: candidate.key,
  };
  const source = await readAll(deps.storage, candidate.key);
  if (!source) return { outcome: { ...outcome, reason: "source_missing" }, served: null };
  outcome.beforeBytes = source.byteLength;
  const result = await optimizeGalleryMedia(candidate, source, deps, signal);
  if ("keep" in result)
    return {
      outcome: { ...outcome, status: "kept", reason: result.keep },
      served: { bytes: source, mime: candidate.mime },
    };
  if ("fail" in result) return { outcome: { ...outcome, reason: result.fail }, served: null };
  outcome.afterBytes = result.bytes.byteLength;
  if (!deps.apply) return { outcome: { ...outcome, status: "would_optimize", reason: result.reason }, served: null };

  const mediaId = randomUUID();
  const key = galleryUploadStorageKey({ itemId: candidate.itemId, mediaId, ext: result.ext });
  const newUrl = `/trends/${candidate.itemId}/uploads/${mediaId}.${result.ext}`;
  const maxBytes = candidate.kind === "image" ? GALLERY_IMAGE_UPLOAD_MAX_BYTES : GALLERY_VIDEO_UPLOAD_MAX_BYTES;
  try {
    await deps.storage.put(key, new Blob([result.bytes]).stream(), {
      contentType: result.mime,
      sizeBytes: result.bytes.byteLength,
    });
    await verifyGalleryUpload(deps.storage, key, result.mime, maxBytes);
    if (!(await compareAndSwap(deps, candidate, newUrl))) {
      await discard(deps, key);
      return { outcome: { ...outcome, status: "cas_miss", reason: "row_changed" }, served: null };
    }
  } catch (error) {
    await discard(deps, key);
    throw error;
  }
  return {
    outcome: { ...outcome, status: "optimized", reason: result.reason, newUrl },
    served: { bytes: result.bytes, mime: result.mime },
  };
}

/**
 * Optimize each candidate in turn. A dry run reads and encodes (so its size
 * estimate is real) but never writes storage or the database. With `apply`, the
 * optimized file goes under a fresh key, is verified like a fresh upload, and
 * replaces the old URL only if the row still holds it. Originals are retired
 * 24 h after the swap: within that rollback window a swap can be undone by
 * restoring the printed URL.
 */
export async function applyTrendMediaBackfill(
  candidates: readonly TrendMediaCandidate[],
  deps: TrendMediaBackfillDeps,
  onOutcome: (outcome: TrendMediaOutcome) => void = () => undefined,
): Promise<TrendMediaOutcome[]> {
  const outcomes: TrendMediaOutcome[] = [];
  for (const candidate of candidates) {
    let outcome: TrendMediaOutcome;
    try {
      outcome = (await backfillOne(candidate, deps)).outcome;
    } catch (error) {
      outcome = {
        itemId: candidate.itemId,
        url: candidate.url,
        columns: candidate.columns,
        status: "failed",
        reason: error instanceof Error ? error.message.slice(0, 200) : "unknown_error",
        beforeBytes: null,
        afterBytes: null,
        newUrl: null,
        originalKey: candidate.key,
      };
    }
    outcomes.push(outcome);
    onOutcome(outcome);
  }
  return outcomes;
}

export type TrendMediaColumnOutcome = "optimized" | "already_optimized" | "skipped_changed" | "skipped_unsupported";

export interface TrendMediaColumnResult {
  outcome: TrendMediaColumnOutcome;
  newUrl?: string;
  posterUrl?: string;
}

/** What the background optimizer needs: the backfill's pool/storage/encoders, always applying. */
export type TrendMediaOptimizeDeps = Omit<TrendMediaBackfillDeps, "apply"> & {
  extractPoster?: (
    bytes: Uint8Array,
    mime: string,
    options?: { signal?: AbortSignal },
  ) => Promise<Uint8Array<ArrayBuffer> | null>;
};

const TREND_MEDIA_ROW_SELECT_SQL =
  "SELECT id, thumbnail_url, submitted_url, motion_url FROM gallery_items WHERE id = $1";

/**
 * Store a poster frame of a video-only trend as a new upload and set it as the
 * still only while the row still has none, so an author's own cover always
 * wins. `thumbnail_auto_poster` marks it, so replacing the clip retires it and
 * the new clip gets its own. Best-effort: the clip swap already landed, so a
 * failure only logs.
 */
async function addVideoPoster(
  deps: TrendMediaOptimizeDeps,
  itemId: string,
  video: ServedMedia,
): Promise<string | undefined> {
  const poster = await (deps.extractPoster ?? extractGalleryVideoPoster)(video.bytes, video.mime);
  if (!poster) return undefined;
  const mediaId = randomUUID();
  const key = galleryUploadStorageKey({ itemId, mediaId, ext: "webp" });
  const posterUrl = `/trends/${itemId}/uploads/${mediaId}.webp`;
  try {
    await deps.storage.put(key, new Blob([poster]).stream(), {
      contentType: "image/webp",
      sizeBytes: poster.byteLength,
    });
    await verifyGalleryUpload(deps.storage, key, "image/webp", GALLERY_IMAGE_UPLOAD_MAX_BYTES);
    const result = await deps.pool.query(
      `UPDATE gallery_items SET thumbnail_url = $2, thumbnail_auto_poster = TRUE
        WHERE id = $1 AND thumbnail_url IS NULL RETURNING id`,
      [itemId, posterUrl],
    );
    if ((result.rowCount ?? 0) > 0) return posterUrl;
  } catch (error) {
    log.warn("trend video poster could not be stored; the card keeps no still", {
      item_id: itemId,
      error: error instanceof Error ? error.message.slice(0, 200) : String(error),
    });
  }
  await discard(deps, key);
  return undefined;
}

/**
 * Optimize one upload column of one trend through the same path as the CLI.
 * The row is re-read first: a column that no longer holds `sourceUrl` means the
 * author replaced it, and the newer file wins. Every column sharing the URL
 * moves together; the original is retired 24 h after the swap. A video-only
 * trend also gets a poster still. A missing source or a file we never optimize
 * is `skipped_unsupported`; an encoder or storage error throws, so the caller's
 * retry policy applies.
 */
export async function optimizeTrendMediaColumn(
  deps: TrendMediaOptimizeDeps,
  job: { itemId: string; column: TrendMediaColumn; sourceUrl: string; signal?: AbortSignal },
): Promise<TrendMediaColumnResult> {
  const { rows } = await deps.pool.query<TrendMediaRow>(TREND_MEDIA_ROW_SELECT_SQL, [job.itemId]);
  const row = rows[0];
  if (!row || row[job.column] !== job.sourceUrl) return { outcome: "skipped_changed" };
  const candidate = planTrendMediaBackfill([row]).candidates.find((c) => c.url === job.sourceUrl);
  if (!candidate) return { outcome: "skipped_unsupported" };

  const { outcome, served } = await backfillOne(candidate, { ...deps, apply: true }, job.signal);
  // A deleted source never comes back, so retrying it only burns attempts.
  if (outcome.status === "failed" && outcome.reason === "source_missing") return { outcome: "skipped_unsupported" };
  if (outcome.status === "failed") throw new Error(`trend media optimization failed: ${outcome.reason}`);
  if (outcome.status === "cas_miss") return { outcome: "skipped_changed" };
  if (outcome.status === "kept" && UNSUPPORTED_KEEP_REASONS.has(outcome.reason))
    return { outcome: "skipped_unsupported" };
  const result: TrendMediaColumnResult =
    outcome.status === "optimized" && outcome.newUrl
      ? { outcome: "optimized", newUrl: outcome.newUrl }
      : { outcome: "already_optimized" };
  if (candidate.kind === "video" && row.thumbnail_url === null && served) {
    // Not tied to the shutdown signal: once the clip swap has committed, a rerun
    // sees the column changed and never reaches this step, so an aborted poster
    // would leave the card without a still for good. One bounded frame
    // (30 s timeout, pixel and thread caps) finishes well inside shutdown.
    const posterUrl = await addVideoPoster(deps, candidate.itemId, served);
    if (posterUrl) result.posterUrl = posterUrl;
  }
  return result;
}
