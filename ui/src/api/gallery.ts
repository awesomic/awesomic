import type { TrendsSortOption } from "../lib/trends-sort-preference";
import { ApiError, request } from "./client";

export interface GalleryItem {
  id: string;
  title: string;
  category: string;
  thumbnailUrl: string | null;
  accessType: "free" | "premium";
  sortOrder: number;
  isPublished?: boolean;
  status?: string;
  runId?: string | null;
  prompt?: string | null;
  submittedUrl?: string | null;
  submittedBy?: string | null;
  submittedByName?: string | null;
  submittedByEmail?: string | null;
  reviewedBy?: string | null;
  reviewedByName?: string | null;
  reviewedAt?: string | null;
  addedBy?: string | null;
  createdAt: string;
  updatedAt?: string;
  activePublishId?: string | null;
  unrecoverableReason?: string | null;
  /** Public media is projected only from the active ready, source-bound L1 render. */
  coverVideoUrl?: string | null;
  coverPosterUrl?: string | null;
  coverGeneration?: number | null;
  /** Same-origin, server-vetted media uploaded directly for this Trend. */
  directMediaUrl?: string | null;
  directMediaType?: "image" | "video" | null;
  motionUrl?: string | null;
  tags?: string[];
  metadata?: Record<string, unknown> | null;
  author?: GalleryAuthor | null;
  authorPrivate?: boolean;
  /** Whether the signed-in viewer liked it; always false for a signed-out viewer. */
  likedByMe?: boolean;
  /** Whether the signed-in viewer submitted it, even when their profile is private. */
  submittedByViewer?: boolean;
  /** Catalog ids of the models and agents used to make it (see lib/trend-models.ts). */
  models?: string[];
  /** Server-decided: Remix can copy this trend's files into the viewer's project. */
  remixable?: boolean;
  /** Admin-only latest-attempt state. Public list responses omit these fields. */
  latestCoverRenderId?: string | null;
  latestCoverStatus?: GalleryCoverRenderStatus | null;
  latestCoverErrorCode?: string | null;
}

export interface GalleryAuthor {
  id: string;
  displayName: string;
  handle: string | null;
  avatarUrl: string | null;
  profileUrl: string;
}

export type GalleryCoverRenderStatus =
  | "queued"
  | "running"
  | "ready"
  | "failed"
  | "cancelled"
  | "superseded"
  | "ambiguous";

const GALLERY_COVER_RENDER_STATUSES = new Set<GalleryCoverRenderStatus>([
  "queued",
  "running",
  "ready",
  "failed",
  "cancelled",
  "superseded",
  "ambiguous",
]);
const SAFE_GALLERY_COVER_ERROR_CODES = new Set([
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
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const GALLERY_COVER_VIDEO_PATTERN =
  /^\/api\/artifacts\/gallery-covers\/([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/cover\.mp4$/i;
const GALLERY_COVER_POSTER_PATTERN =
  /^\/api\/artifacts\/gallery-covers\/([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/poster\.jpg$/i;
const DIRECT_MEDIA_PATTERN =
  /^\/api\/trends\/([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/uploads\/([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.(jpg|png|gif|webp|mp4|webm|mov)$/i;

export const TREND_COVER_ACCEPT = "image/jpeg,image/png,image/gif,image/webp";
export const TREND_MOTION_ACCEPT = "video/mp4,video/webm,video/quicktime";
const IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const VIDEO_MIME_TYPES = new Set(["video/mp4", "video/webm", "video/quicktime"]);
const MAX_TREND_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TREND_VIDEO_BYTES = 100 * 1024 * 1024;

export function trendMediaValidationError(file: File): string | null {
  const mimeType = file.type.toLowerCase();
  const kind = IMAGE_MIME_TYPES.has(mimeType) ? "image" : VIDEO_MIME_TYPES.has(mimeType) ? "video" : null;
  if (!kind) return "Choose a JPG, PNG, GIF, WebP, MP4, WebM, or MOV file.";
  if (file.size === 0) return "The selected file is empty.";
  const limit = kind === "image" ? MAX_TREND_IMAGE_BYTES : MAX_TREND_VIDEO_BYTES;
  if (file.size > limit) return `${kind === "image" ? "Images" : "Videos"} must be ${limit / 1024 / 1024} MB or less.`;
  return null;
}

export function trendCoverValidationError(file: File): string | null {
  if (!IMAGE_MIME_TYPES.has(file.type.toLowerCase())) return "The cover must be a JPG, PNG, GIF, or WebP image.";
  return trendMediaValidationError(file);
}

export function trendMotionValidationError(file: File): string | null {
  if (!VIDEO_MIME_TYPES.has(file.type.toLowerCase())) return "The motion clip must be an MP4, WebM, or MOV video.";
  return trendMediaValidationError(file);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function countOrZero(value: unknown): number {
  return Number.isInteger(value) && (value as number) >= 0 ? (value as number) : 0;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function isGalleryCoverStatus(value: unknown): value is GalleryCoverRenderStatus {
  return typeof value === "string" && GALLERY_COVER_RENDER_STATUSES.has(value as GalleryCoverRenderStatus);
}

function sanitizedCoverError(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return null;
  return SAFE_GALLERY_COVER_ERROR_CODES.has(value) ? value : "render_failed";
}

/** Parse only the additive cover projection; legacy Gallery fields retain their existing boundary owner. */
export function parseGalleryItemCoverFields(raw: unknown): GalleryItem {
  if (!isRecord(raw)) throw new Error("Invalid gallery item response");
  const item = { ...raw } as unknown as GalleryItem;
  if (Object.hasOwn(raw, "author")) {
    const author = raw.author;
    item.author =
      isRecord(author) &&
      typeof author.id === "string" &&
      typeof author.displayName === "string" &&
      (author.handle === null || typeof author.handle === "string") &&
      (author.avatarUrl === null || typeof author.avatarUrl === "string") &&
      typeof author.profileUrl === "string"
        ? {
            id: author.id,
            displayName: author.displayName,
            handle: author.handle as string | null,
            avatarUrl: author.avatarUrl as string | null,
            profileUrl: author.profileUrl,
          }
        : null;
  }
  if (Object.hasOwn(raw, "tags"))
    item.tags = Array.isArray(raw.tags) ? raw.tags.filter((tag): tag is string => typeof tag === "string") : [];
  if (Object.hasOwn(raw, "metadata")) item.metadata = isRecord(raw.metadata) ? raw.metadata : null;
  item.likedByMe = raw.likedByMe === true;
  item.submittedByViewer = raw.submittedByViewer === true;
  item.models = stringList(raw.models);
  item.remixable = raw.remixable === true;
  const videoMatch =
    typeof raw.coverVideoUrl === "string" ? raw.coverVideoUrl.match(GALLERY_COVER_VIDEO_PATTERN) : null;
  const posterMatch =
    typeof raw.coverPosterUrl === "string" ? raw.coverPosterUrl.match(GALLERY_COVER_POSTER_PATTERN) : null;
  const validPublicCover =
    videoMatch !== null &&
    posterMatch !== null &&
    videoMatch[1]?.toLowerCase() === posterMatch[1]?.toLowerCase() &&
    Number.isInteger(raw.coverGeneration) &&
    (raw.coverGeneration as number) > 0;
  item.coverVideoUrl = validPublicCover ? (raw.coverVideoUrl as string) : null;
  item.coverPosterUrl = validPublicCover ? (raw.coverPosterUrl as string) : null;
  item.coverGeneration = validPublicCover ? (raw.coverGeneration as number) : null;

  const motionMatch = typeof raw.motionUrl === "string" ? raw.motionUrl.match(DIRECT_MEDIA_PATTERN) : null;
  item.motionUrl =
    motionMatch &&
    typeof raw.id === "string" &&
    motionMatch[1]?.toLowerCase() === raw.id.toLowerCase() &&
    ["mp4", "webm", "mov"].includes(motionMatch[3]?.toLowerCase() ?? "")
      ? (raw.motionUrl as string)
      : null;

  const directMediaMatch = typeof raw.assetUrl === "string" ? raw.assetUrl.match(DIRECT_MEDIA_PATTERN) : null;
  const directMediaType = raw.assetKind === "image" || raw.assetKind === "video" ? raw.assetKind : null;
  const directMediaExtension = directMediaMatch?.[3]?.toLowerCase();
  const directMediaBelongsToItem =
    typeof raw.id === "string" && directMediaMatch?.[1]?.toLowerCase() === raw.id.toLowerCase();
  const directMediaTypeMatchesExtension =
    (directMediaType === "image" && ["jpg", "png", "gif", "webp"].includes(directMediaExtension ?? "")) ||
    (directMediaType === "video" && ["mp4", "webm", "mov"].includes(directMediaExtension ?? ""));
  item.directMediaUrl =
    directMediaMatch && directMediaBelongsToItem && directMediaTypeMatchesExtension ? (raw.assetUrl as string) : null;
  item.directMediaType = item.directMediaUrl ? directMediaType : null;
  if ((Object.hasOwn(raw, "assetUrl") || Object.hasOwn(raw, "assetKind")) && !item.directMediaUrl) {
    if (item.thumbnailUrl === raw.assetUrl) item.thumbnailUrl = null;
  }

  if (
    Object.hasOwn(raw, "latestCoverRenderId") ||
    Object.hasOwn(raw, "latestCoverStatus") ||
    Object.hasOwn(raw, "latestCoverErrorCode")
  ) {
    item.latestCoverRenderId =
      raw.latestCoverRenderId === null || raw.latestCoverRenderId === undefined
        ? null
        : typeof raw.latestCoverRenderId === "string" && UUID_PATTERN.test(raw.latestCoverRenderId)
          ? raw.latestCoverRenderId
          : null;
    item.latestCoverStatus = isGalleryCoverStatus(raw.latestCoverStatus) ? raw.latestCoverStatus : null;
    item.latestCoverErrorCode = sanitizedCoverError(raw.latestCoverErrorCode);
  }
  return item;
}

function parseItems(raw: unknown): GalleryItem[] {
  if (!Array.isArray(raw)) throw new Error("Invalid gallery items response");
  return raw.map(parseGalleryItemCoverFields);
}

function parseItemEnvelope(raw: unknown): { item: GalleryItem } {
  if (!isRecord(raw)) throw new Error("Invalid gallery item response");
  return { ...(raw as object), item: parseGalleryItemCoverFields(raw.item) } as { item: GalleryItem };
}

export interface GalleryCoverRender {
  id: string;
  generation: number;
  status: GalleryCoverRenderStatus;
  errorCode: string | null;
}

export interface GalleryCategoryOption {
  slug: string;
  label: string;
  published: boolean;
}

interface GalleryListResponse {
  items: GalleryItem[];
  /** Total approved+published items matching the query, ignoring limit/offset — drives "has more". */
  total: number;
  categories?: string[];
  categoryOptions?: GalleryCategoryOption[];
}

function parseCategoryOptions(raw: unknown): { categoryOptions?: GalleryCategoryOption[] } {
  if (!Array.isArray(raw)) return {};
  const options = raw.filter(
    (value): value is GalleryCategoryOption =>
      isRecord(value) &&
      typeof value.slug === "string" &&
      typeof value.label === "string" &&
      typeof value.published === "boolean",
  );
  return options.length === raw.length ? { categoryOptions: options } : {};
}

/** Which Trends a list shows. The server owns the match rule for every field. */
export interface GalleryListFilter {
  category?: string;
  q?: string;
  tag?: string;
  /** A trend model catalog id; an unknown id yields an empty list. */
  model?: string;
}

function writeGalleryListFilter(searchParams: URLSearchParams, filter: GalleryListFilter | undefined): void {
  if (filter?.category) searchParams.set("category", filter.category);
  if (filter?.q) searchParams.set("q", filter.q);
  if (filter?.tag) searchParams.set("tag", filter.tag);
  if (filter?.model) searchParams.set("model", filter.model);
}

export async function fetchPublished(
  params?: GalleryListFilter & {
    sort?: TrendsSortOption;
    offset?: number;
    limit?: number;
  },
): Promise<GalleryListResponse> {
  const searchParams = new URLSearchParams();
  writeGalleryListFilter(searchParams, params);
  if (params?.sort) searchParams.set("sort", params.sort);
  if (params?.offset != null) searchParams.set("offset", String(params.offset));
  if (params?.limit != null) searchParams.set("limit", String(params.limit));
  const qs = searchParams.toString();
  const raw = await request<unknown>(`/trends${qs ? `?${qs}` : ""}`);
  if (!isRecord(raw) || typeof raw.total !== "number") throw new Error("Invalid gallery list response");
  return {
    items: parseItems(raw.items),
    total: raw.total,
    ...(Array.isArray(raw.categories) && raw.categories.every((value) => typeof value === "string")
      ? { categories: raw.categories }
      : {}),
    ...parseCategoryOptions(raw.categoryOptions),
  };
}

export async function fetchGalleryItem(id: string): Promise<{ item: GalleryItem }> {
  return parseItemEnvelope(await request<unknown>(`/trends/${id}`));
}

export async function fetchAll(filter?: GalleryListFilter): Promise<{
  items: GalleryItem[];
  categories?: string[];
  categoryOptions?: GalleryCategoryOption[];
}> {
  const searchParams = new URLSearchParams();
  writeGalleryListFilter(searchParams, filter);
  const qs = searchParams.toString();
  const raw = await request<unknown>(`/admin/gallery${qs ? `?${qs}` : ""}`);
  if (!isRecord(raw)) throw new Error("Invalid gallery list response");
  return {
    items: parseItems(raw.items),
    ...(Array.isArray(raw.categories) && raw.categories.every((value) => typeof value === "string")
      ? { categories: raw.categories }
      : {}),
    ...parseCategoryOptions(raw.categoryOptions),
  };
}

/** One reference that stops a shared page from being frozen into a showcase. */
export interface FreezeRejection {
  code: string;
  ref: string;
  referencedFrom: string;
  scheme?: string;
}

/** The submit endpoint refused the page and said which references to fix. */
export class FreezeRejectedError extends Error {
  readonly rejections: FreezeRejection[];

  constructor(message: string, rejections: FreezeRejection[]) {
    super(message);
    this.name = "FreezeRejectedError";
    this.rejections = rejections;
  }
}

/** Parse the 400 body's `rejections` once, here, so no caller reads raw wire JSON. */
function freezeRejectionsFromError(error: ApiError): FreezeRejection[] | null {
  const body = error.body;
  if (error.status !== 400 || !isRecord(body) || !Array.isArray(body.rejections)) return null;
  const rejections: FreezeRejection[] = [];
  for (const entry of body.rejections) {
    if (!isRecord(entry) || typeof entry.code !== "string" || typeof entry.ref !== "string") continue;
    rejections.push({
      code: entry.code,
      ref: entry.ref,
      referencedFrom: typeof entry.referenced_from === "string" ? entry.referenced_from : "",
      ...(typeof entry.scheme === "string" ? { scheme: entry.scheme } : {}),
    });
  }
  return rejections.length > 0 ? rejections : null;
}

export async function submitGeneration(data: {
  url: string;
  title: string;
  category: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
  models?: string[];
}): Promise<{ item: GalleryItem; message: string }> {
  const raw = await request<unknown>("/trends/submit", { method: "POST", body: data }).catch((err: unknown) => {
    const rejections = err instanceof ApiError ? freezeRejectionsFromError(err) : null;
    throw rejections ? new FreezeRejectedError(err instanceof Error ? err.message : "", rejections) : err;
  });
  if (!isRecord(raw) || typeof raw.message !== "string") throw new Error("Invalid submission response");
  return { item: parseItemEnvelope(raw).item, message: raw.message };
}

export async function fetchMySubmissions(): Promise<{
  items: GalleryItem[];
  categories: string[];
  categoryOptions?: GalleryCategoryOption[];
}> {
  const raw = await request<unknown>("/me/submissions");
  if (!isRecord(raw) || !Array.isArray(raw.items)) throw new Error("Invalid submissions response");
  return {
    items: parseItems(raw.items),
    categories:
      Array.isArray(raw.categories) && raw.categories.every((value) => typeof value === "string") ? raw.categories : [],
    ...parseCategoryOptions(raw.categoryOptions),
  };
}

export async function updateMySubmission(
  id: string,
  updates: {
    title?: string;
    category?: string;
    submittedUrl?: string;
    tags?: string[];
    metadata?: Record<string, unknown>;
    models?: string[];
  },
): Promise<{ item: GalleryItem }> {
  const raw = await request<unknown>(`/me/submissions/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: updates,
  });
  return parseItemEnvelope(raw);
}

export async function fetchMySubmission(id: string): Promise<{ item: GalleryItem }> {
  return parseItemEnvelope(await request<unknown>(`/me/submissions/${encodeURIComponent(id)}`));
}

/** What a trend file is, decided by the server (mime first, extension second). */
export const GALLERY_FILE_KINDS = [
  "html",
  "style",
  "script",
  "image",
  "font",
  "video",
  "audio",
  "data",
  "other",
] as const;
export type GalleryFileKind = (typeof GALLERY_FILE_KINDS)[number];

/** One listed file: name, size and kind only. Bytes never leave the server. */
export interface GalleryFile {
  path: string;
  size: number;
  mime: string | null;
  kind: GalleryFileKind;
}

export interface GalleryFilesResponse {
  files: GalleryFile[];
  truncated: boolean;
  /** Every listed file's bytes added up; null when the server did not say. */
  totalBytes: number | null;
  /** The page the trend opens on, relative to the bundle root. */
  entryPath: string | null;
}

function parseGalleryFileKind(value: unknown): GalleryFileKind {
  // An unknown kind (a newer server) shows as a plain file instead of failing the whole list.
  return GALLERY_FILE_KINDS.find((kind) => kind === value) ?? "other";
}

function parseGalleryFilesResponse(raw: unknown): GalleryFilesResponse {
  if (!isRecord(raw) || !Array.isArray(raw.files)) throw new Error("Invalid trend files response");
  const files: GalleryFile[] = [];
  for (const entry of raw.files) {
    if (!isRecord(entry) || typeof entry.path !== "string" || entry.path.length === 0) continue;
    files.push({
      path: entry.path,
      size: countOrZero(entry.size),
      mime: typeof entry.mime === "string" ? entry.mime : null,
      kind: parseGalleryFileKind(entry.kind),
    });
  }
  return {
    files,
    truncated: raw.truncated === true,
    totalBytes: Number.isInteger(raw.totalBytes) && (raw.totalBytes as number) >= 0 ? (raw.totalBytes as number) : null,
    entryPath: typeof raw.entryPath === "string" && raw.entryPath.length > 0 ? raw.entryPath : null,
  };
}

export async function fetchGalleryItemFiles(
  id: string,
  access: "public" | "owner" | "admin",
): Promise<GalleryFilesResponse> {
  const base = access === "owner" ? "/me/submissions" : access === "admin" ? "/admin/gallery" : "/trends";
  return parseGalleryFilesResponse(await request<unknown>(`${base}/${encodeURIComponent(id)}/files`));
}

/** A short-lived private URL for the owner's or an admin's live preview of a trend. */
export interface TrendPreviewLink {
  /** API-relative path under `/artifacts/gallery-preview/`; prefix it with the API base. */
  url: string;
  expiresAt: number;
}

const TREND_PREVIEW_PATH = /^\/artifacts\/gallery-preview\/[A-Za-z0-9_.-]+\/[^?#]*$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function parseTrendPreviewLink(raw: unknown): TrendPreviewLink {
  if (!isRecord(raw) || typeof raw.url !== "string" || !TREND_PREVIEW_PATH.test(raw.url)) {
    throw new Error("Invalid trend preview link");
  }
  const path = raw.url.slice("/artifacts/gallery-preview/".length).split("/");
  let decodedSegments: string[];
  try {
    decodedSegments = path.map((segment) => decodeURIComponent(segment));
  } catch {
    throw new Error("Invalid trend preview link");
  }
  // A decoded segment that is a dot path or still holds a separator could step out of the copy.
  if (decodedSegments.some((segment) => segment === "." || segment === ".." || /[/\\]/.test(segment))) {
    throw new Error("Invalid trend preview link");
  }
  const expiresAt =
    typeof raw.expiresAt === "string" && ISO_INSTANT.test(raw.expiresAt) ? Date.parse(raw.expiresAt) : Number.NaN;
  // Date.parse rolls an impossible calendar date (Feb 31) forward; a real instant round-trips.
  if (
    !Number.isFinite(expiresAt) ||
    new Date(expiresAt).toISOString().slice(0, 19) !== String(raw.expiresAt).slice(0, 19)
  ) {
    throw new Error("Invalid trend preview link");
  }
  return { url: raw.url, expiresAt };
}

/** Owner or admin only; anyone else gets a 404. */
export async function createTrendPreviewLink(id: string): Promise<TrendPreviewLink> {
  return parseTrendPreviewLink(
    await request<unknown>(`/trends/${encodeURIComponent(id)}/preview-link`, { method: "POST", retry: false }),
  );
}

export async function withdrawMySubmission(id: string): Promise<void> {
  await request<unknown>(`/me/submissions/${encodeURIComponent(id)}`, { method: "DELETE" });
}

async function putSubmissionCoverSlot(
  id: string,
  slot: "cover" | "motion",
  file: File,
): Promise<{ item: GalleryItem }> {
  const validationError = slot === "cover" ? trendCoverValidationError(file) : trendMotionValidationError(file);
  if (validationError) throw new Error(validationError);
  const raw = await request<unknown>(`/me/submissions/${encodeURIComponent(id)}/${slot}`, {
    method: "PUT",
    body: file,
    headers: {
      "Content-Type": file.type.toLowerCase(),
      "X-File-Name": encodeURIComponent(file.name || `trend-${slot}`),
    },
    retry: false,
    timeout: 300_000,
  });
  return parseItemEnvelope(raw);
}

export const replaceMySubmissionCover = (id: string, file: File) => putSubmissionCoverSlot(id, "cover", file);
export const replaceMySubmissionMotion = (id: string, file: File) => putSubmissionCoverSlot(id, "motion", file);

export async function updateItem(id: string, updates: Partial<GalleryItem>): Promise<{ item: GalleryItem }> {
  const raw = await request<unknown>(`/admin/gallery/${id}`, {
    method: "PATCH",
    body: updates,
  });
  return parseItemEnvelope(raw);
}

export async function deleteItem(id: string): Promise<void> {
  await request(`/admin/gallery/${id}`, { method: "DELETE" });
}

export async function reorderItems(items: { id: string }[]): Promise<{ message: string }> {
  return request<{ message: string }>("/admin/gallery/reorder", {
    method: "POST",
    body: { items },
  });
}

export async function reviewItem(id: string, status: "approved" | "rejected"): Promise<{ item: GalleryItem }> {
  const raw = await request<unknown>(`/admin/gallery/${id}/review`, {
    method: "PATCH",
    body: { status },
  });
  return parseItemEnvelope(raw);
}

export async function rerunCover(
  id: string,
  idempotencyKey: string,
): Promise<{ coverRender: GalleryCoverRender; idempotencyReplay: boolean }> {
  const raw = await request<unknown>(`/admin/gallery/${encodeURIComponent(id)}/cover/rerun`, {
    method: "POST",
    headers: { "Idempotency-Key": idempotencyKey },
  });
  if (!isRecord(raw) || !isRecord(raw.coverRender)) throw new Error("Invalid gallery cover rerun response");
  const render = raw.coverRender;
  if (
    typeof render.id !== "string" ||
    !UUID_PATTERN.test(render.id) ||
    !Number.isInteger(render.generation) ||
    (render.generation as number) < 1 ||
    !isGalleryCoverStatus(render.status) ||
    !(render.errorCode === null || render.errorCode === undefined || typeof render.errorCode === "string") ||
    typeof raw.idempotencyReplay !== "boolean"
  ) {
    throw new Error("Invalid gallery cover rerun response");
  }
  return {
    coverRender: {
      id: render.id,
      generation: render.generation as number,
      status: render.status,
      errorCode: sanitizedCoverError(render.errorCode),
    },
    idempotencyReplay: raw.idempotencyReplay,
  };
}

export interface ClonedTask {
  id: string;
  title: string;
  status: string;
  brief?: string;
  role?: string;
  artifactRunId?: string;
  artifactPhase?: string;
  /** Server-owned relative path containing the copied Trend inside a shared project workspace. */
  workspaceSourcePath?: string;
}

export async function cloneGalleryItem(
  id: string,
  input: { projectId: string; idempotencyKey: string },
): Promise<{ task: ClonedTask }> {
  return request<{ task: ClonedTask }>(`/trends/${id}/clone`, {
    method: "POST",
    body: { projectId: input.projectId },
    headers: { "Idempotency-Key": input.idempotencyKey },
  });
}

export function cloneErrorMessage(err: unknown, fallback = "We couldn't copy this design. Please try again."): string {
  return err instanceof ApiError && err.status < 500 ? err.message : fallback;
}

// ---------------------------------------------------------------------------
// Trends social: likes, sections, similar, model detection, category order
// ---------------------------------------------------------------------------

export interface TrendLikeState {
  liked: boolean;
}

function parseLikeState(raw: unknown): TrendLikeState {
  if (!isRecord(raw) || typeof raw.liked !== "boolean") throw new Error("Invalid like response");
  return { liked: raw.liked };
}

/** Like a public trend (idempotent). 404 when the trend is not public. */
export async function likeTrend(id: string): Promise<TrendLikeState> {
  return parseLikeState(await request<unknown>(`/trends/${encodeURIComponent(id)}/like`, { method: "POST" }));
}

/** Remove the viewer's like (idempotent, works on unpublished trends too). */
export async function unlikeTrend(id: string): Promise<TrendLikeState> {
  return parseLikeState(await request<unknown>(`/trends/${encodeURIComponent(id)}/like`, { method: "DELETE" }));
}

/** The signed-in viewer's own liked trends, newest like first. */
export async function fetchLikedTrends(params?: {
  offset?: number;
  limit?: number;
}): Promise<{ items: GalleryItem[]; total: number }> {
  const searchParams = new URLSearchParams();
  if (params?.offset != null) searchParams.set("offset", String(params.offset));
  if (params?.limit != null) searchParams.set("limit", String(params.limit));
  const qs = searchParams.toString();
  const raw = await request<unknown>(`/me/liked-trends${qs ? `?${qs}` : ""}`);
  if (!isRecord(raw) || typeof raw.total !== "number") throw new Error("Invalid liked trends response");
  return { items: parseItems(raw.items), total: raw.total };
}

export interface TrendSection {
  slug: string;
  label: string;
  /** Every public trend in the category, not just the ones returned. */
  total: number;
  items: GalleryItem[];
}

/** Non-empty categories in admin order, each with its first `per` trends. */
export async function fetchTrendSections(params?: { per?: number }): Promise<{ sections: TrendSection[] }> {
  const qs = params?.per != null ? `?per=${params.per}` : "";
  const raw = await request<unknown>(`/trends/sections${qs}`);
  if (!isRecord(raw) || !Array.isArray(raw.sections)) throw new Error("Invalid trend sections response");
  return {
    sections: raw.sections.map((section) => {
      if (
        !isRecord(section) ||
        typeof section.slug !== "string" ||
        typeof section.label !== "string" ||
        typeof section.total !== "number"
      ) {
        throw new Error("Invalid trend section");
      }
      return { slug: section.slug, label: section.label, total: section.total, items: parseItems(section.items) };
    }),
  };
}

/** Public trends like this one (same category first). 404 when the trend is not public. */
export async function fetchSimilarTrends(id: string, params?: { limit?: number }): Promise<{ items: GalleryItem[] }> {
  const qs = params?.limit != null ? `?limit=${params.limit}` : "";
  const raw = await request<unknown>(`/trends/${encodeURIComponent(id)}/similar${qs}`);
  if (!isRecord(raw)) throw new Error("Invalid similar trends response");
  return { items: parseItems(raw.items) };
}

export interface DetectedTrendModels {
  models: string[];
  categoryHint: string | null;
}

/**
 * Suggest models and a category from the chat a submission links to. Always
 * answers; a link the viewer may not read yields no models and no hint.
 */
export async function detectTrendModels(url: string): Promise<DetectedTrendModels> {
  const raw = await request<unknown>("/trends/detect", { method: "POST", body: { url } });
  if (!isRecord(raw)) throw new Error("Invalid model detection response");
  return {
    models: stringList(raw.models),
    categoryHint: typeof raw.categoryHint === "string" ? raw.categoryHint : null,
  };
}

/**
 * Admin: set the category block order. `slugs` are active category slugs, no
 * duplicates. Answers with every category option in the saved order.
 */
export async function reorderTrendCategories(
  slugs: string[],
): Promise<{ message: string; categoryOptions?: GalleryCategoryOption[] }> {
  const raw = await request<unknown>("/admin/gallery/categories/reorder", { method: "POST", body: { slugs } });
  if (!isRecord(raw)) throw new Error("Invalid category order response");
  return {
    message: typeof raw.message === "string" ? raw.message : "",
    ...parseCategoryOptions(raw.categoryOptions),
  };
}

/** The viewer's own trend: an owner view, or a public item the server marks as theirs (private profile included). */
export function viewerOwnsTrend(item: GalleryItem, ownerView: boolean): boolean {
  return ownerView || item.submittedByViewer === true;
}
