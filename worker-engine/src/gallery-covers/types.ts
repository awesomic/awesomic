import { isValidUUID, ValidationError } from "@/shared/index.ts";

export const GALLERY_COVER_RENDER_STATUSES = [
  "queued",
  "running",
  "ready",
  "failed",
  "cancelled",
  "superseded",
  "ambiguous",
] as const;

export type GalleryCoverRenderStatus = (typeof GALLERY_COVER_RENDER_STATUSES)[number];
export const GALLERY_COVER_RENDER_SPEC_VERSION = "gallery-cover-v1";
export const GALLERY_COVER_LIVE_STATUSES = ["queued", "running"] as const;

const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const SAFE_ERROR_CODES = new Set([
  "cancelled",
  "completion_indeterminate",
  "lease_expired",
  "media_invalid",
  "probe_rejected",
  "render_failed",
  "render_timeout",
  "source_unavailable",
  "toolchain_unavailable",
]);

export function parseGalleryCoverIdempotencyKey(raw: string | null): string {
  const key = raw?.trim() ?? "";
  if (!key) {
    throw new ValidationError("Idempotency-Key header is required", { "Idempotency-Key": "missing or empty" });
  }
  if (key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new ValidationError(`Idempotency-Key must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`, {
      "Idempotency-Key": "too long",
    });
  }
  return key;
}

export function sanitizeGalleryCoverErrorCode(raw: string): string {
  return SAFE_ERROR_CODES.has(raw) ? raw : "render_failed";
}

export function galleryCoverVideoUrl(renderId: string): string {
  return `/api/artifacts/gallery-covers/${renderId}/cover.mp4`;
}

export function galleryCoverPosterUrl(renderId: string): string {
  return `/api/artifacts/gallery-covers/${renderId}/poster.jpg`;
}

export interface GalleryCoverProjectionRow {
  active_cover_render_id?: string | null;
  active_cover_render_status?: string | null;
  active_cover_generation?: number | null;
}

export function projectGalleryCoverFields(row: GalleryCoverProjectionRow): {
  cover_video_url: string | null;
  cover_poster_url: string | null;
  cover_generation: number | null;
} {
  if (
    row.active_cover_render_status !== "ready" ||
    !row.active_cover_render_id ||
    !Number.isInteger(row.active_cover_generation) ||
    (row.active_cover_generation ?? 0) < 1
  ) {
    return { cover_video_url: null, cover_poster_url: null, cover_generation: null };
  }
  return {
    cover_video_url: galleryCoverVideoUrl(row.active_cover_render_id),
    cover_poster_url: galleryCoverPosterUrl(row.active_cover_render_id),
    cover_generation: row.active_cover_generation as number,
  };
}

export function projectAdminGalleryCoverFields(row: {
  latest_cover_render_id?: string | null;
  latest_cover_render_status?: string | null;
  latest_cover_error_code?: string | null;
}): {
  latest_cover_render_id: string | null;
  latest_cover_status: GalleryCoverRenderStatus | null;
  latest_cover_error_code: string | null;
} {
  const status =
    GALLERY_COVER_RENDER_STATUSES.find((candidate) => candidate === row.latest_cover_render_status) ?? null;
  return {
    latest_cover_render_id: row.latest_cover_render_id ?? null,
    latest_cover_status: status,
    latest_cover_error_code: row.latest_cover_error_code
      ? sanitizeGalleryCoverErrorCode(row.latest_cover_error_code)
      : null,
  };
}

export interface GalleryCoverRenderJob {
  id: string;
  galleryItemId: string;
  sourcePublishId: string;
  manifestHash: string;
  renderSpecVersion: string;
  generation: number;
  status: GalleryCoverRenderStatus;
  idempotencyKey: string;
  errorCode: string | null;
}

export interface GalleryCoverCompletion {
  renderId: string;
  leaseToken: string;
  videoStorageKey: string;
  posterStorageKey: string;
  videoSha256: string;
  posterSha256: string;
  videoBytes: number;
  posterBytes: number;
  renderDurationMs: number;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const MAX_VIDEO_BYTES = 2 * 1024 * 1024;
const MAX_POSTER_BYTES = 180 * 1024;
const MAX_RENDER_DURATION_MS = 300_000;
export const MAX_GALLERY_COVER_LEASE_SECONDS = 60 * 60;
export const GALLERY_COVER_LEASE_SECONDS = 15 * 60;
export const GALLERY_COVER_LEASE_RENEW_INTERVAL_MS = 60_000;

export interface GalleryCoverSourceFile {
  relativePath: string;
  sizeBytes: number;
  sha256: string;
}

function isStorageKey(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > 512 || value.includes("\0")) return false;
  if (value.startsWith("/") || value.includes("\\")) return false;
  return value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function isBoundedPositiveInteger(value: unknown, max: number): value is number {
  return Number.isInteger(value) && (value as number) > 0 && (value as number) <= max;
}

/** Parse the renderer/storage receipt once before any ready-state database write. */
export function parseGalleryCoverCompletion(raw: unknown): GalleryCoverCompletion {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("Invalid gallery cover completion");
  }
  const value = raw as Record<string, unknown>;
  const allowed = new Set([
    "renderId",
    "leaseToken",
    "videoStorageKey",
    "posterStorageKey",
    "videoSha256",
    "posterSha256",
    "videoBytes",
    "posterBytes",
    "renderDurationMs",
  ]);
  if (
    Object.keys(value).some((key) => !allowed.has(key)) ||
    typeof value.renderId !== "string" ||
    !isValidUUID(value.renderId) ||
    typeof value.leaseToken !== "string" ||
    !isValidUUID(value.leaseToken) ||
    !isStorageKey(value.videoStorageKey) ||
    !isStorageKey(value.posterStorageKey) ||
    typeof value.videoSha256 !== "string" ||
    !SHA256_HEX.test(value.videoSha256) ||
    typeof value.posterSha256 !== "string" ||
    !SHA256_HEX.test(value.posterSha256) ||
    !isBoundedPositiveInteger(value.videoBytes, MAX_VIDEO_BYTES) ||
    !isBoundedPositiveInteger(value.posterBytes, MAX_POSTER_BYTES) ||
    !isBoundedPositiveInteger(value.renderDurationMs, MAX_RENDER_DURATION_MS)
  ) {
    throw new ValidationError("Invalid gallery cover completion");
  }
  return value as unknown as GalleryCoverCompletion;
}
