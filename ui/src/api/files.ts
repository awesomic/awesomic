/**
 * Files API wrapper — sequential chunk upload, list, get, delete, text-save. Pairs
 * with backend `api/routes/files.ts` (T1.A.4). Uses `client.ts request()` for
 * snake↔camel conversion; direct XHR/fetch paths that bypass `request()`
 * (same-origin chunk XHR) convert explicitly via `snakeToCamel`.
 */

import {
  decodeCompleteUtf8,
  PROMPT_ATTACHMENT_TEXT_PREVIEW_MAX_BYTES,
} from "../components/prompt/prompt-attachment-preview";
import { filenameFromContentDisposition, saveBlobAsFile } from "../lib/download-files";
import { normalizeUploadTransportError } from "../lib/project-files-errors";
import { STORAGE_KEYS } from "../lib/storage-keys";
import { snakeToCamel } from "./case";
import { API_BASE, ApiError, request } from "./client";

export { PROMPT_ATTACHMENT_TEXT_PREVIEW_MAX_BYTES };

export const CHAT_ATTACHMENT_UPLOAD_PURPOSE = "chat_attachment";

export type ProjectFileKind = "file" | "link" | "video" | "design_md" | "generated_artifact";
/** `private`: a file attached in a direct message, readable only by its two members. */
export type UploadStatus = "pending" | "active" | "failed" | "private";

export interface ProjectFile {
  id: string;
  projectId: string;
  parentFolderId: string | null;
  kind: ProjectFileKind;
  name: string;
  mimeType: string | null;
  /** BIGINT from Postgres arrives as a string for precision safety — consumers
   *  MUST coerce (see `formatBytes` in FileInspector). */
  sizeBytes: number | string | null;
  storagePath: string | null;
  externalUrl: string | null;
  purpose: string | null;
  labels: string[];
  metadata: Record<string, unknown>;
  uploadStatus: UploadStatus;
  currentVersionId: string | null;
  /** Run that produced this file — only populated for `kind='generated_artifact'`. */
  sourceRunId: string | null;
  /** Task that owns `sourceRunId`, populated for generated artifacts when available. */
  sourceTaskId?: string | null;
  sourceTaskTitle?: string | null;
  sourceTaskBrief?: string | null;
  sourceTaskCreatedByName?: string | null;
  sourceTaskCreatedByEmail?: string | null;
  siteId?: string | null;
  siteName?: string | null;
  siteSlug?: string | null;
  siteStatus?: "draft" | "published" | "publish_failed" | "unpublished" | "archived" | null;
  sitePrimaryDomain?: string | null;
  sitePublishedUrl?: string | null;
  uploadedBy: string | null;
  uploadedByName: string | null;
  uploadedByEmail: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface UploadInitInput {
  /** The project the file is uploaded to; omitted when `chatId` names a direct message instead. */
  projectId?: string;
  /** A direct message whose members alone may read the file; it never shows in a project's Files. */
  chatId?: string;
  parentFolderId?: string | null;
  name: string;
  mimeType: string;
  sizeBytes: number;
  purpose?: string | null;
  idempotencyKey: string;
}

export interface UploadInitResult {
  fileId: string;
  upload: { chunkBytes: number; nextIndex: number; nextOffset: number; state: string };
}

interface UploadRequestOptions {
  signal?: AbortSignal;
}

export async function uploadInit(input: UploadInitInput, options?: UploadRequestOptions): Promise<UploadInitResult> {
  try {
    return await request<UploadInitResult>("/files/upload-init", {
      method: "POST",
      body: input as unknown as Record<string, unknown>,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    // Over-limit refusals are normalised here so no upload call site has to
    // recognise a bare 413 (the edge proxy answers with HTML, so there is no
    // code or message field to map).
    throw normalizeUploadTransportError(err);
  }
}

export interface UploadChunkAck {
  acknowledgedBytes: number;
  nextIndex: number;
  nextOffset: number;
  state: string;
}
export interface UploadChunkStatus extends UploadChunkAck {
  retryable?: boolean;
  errorCode?: string;
  file?: ProjectFile;
}

export async function uploadChunk(
  fileId: string,
  index: number,
  body: Blob,
  offset: number,
  sha256: string,
  signal?: AbortSignal,
  onProgress?: (loaded: number, total: number) => void,
): Promise<UploadChunkAck> {
  const token = localStorage.getItem(STORAGE_KEYS.authToken);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason instanceof Error ? signal.reason : new Error("upload_aborted"));
    const xhr = new XMLHttpRequest();
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      xhr.upload.onprogress = null;
      fn();
    };
    xhr.open("PUT", `/api/files/${fileId}/upload-chunks/${index}`, true);
    if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("X-Upload-Offset", String(offset));
    xhr.setRequestHeader("X-Chunk-Sha256", sha256);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(offset + event.loaded, offset + event.total);
    };
    const abort = () => {
      settle(() => reject(signal?.reason instanceof Error ? signal.reason : new Error("upload_aborted")));
      xhr.abort();
    };
    signal?.addEventListener("abort", abort, { once: true });
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const result = snakeToCamel<UploadChunkAck>(JSON.parse(xhr.responseText));
          settle(() => resolve(result));
        } catch (e) {
          settle(() => reject(e));
        }
      } else {
        const error = new ApiError({ status: xhr.status, body: xhr.responseText }) as ApiError & {
          retryAfterMs?: number;
        };
        if (xhr.status === 429) {
          const raw = typeof xhr.getResponseHeader === "function" ? xhr.getResponseHeader("Retry-After") : null;
          const seconds = raw ? Number(raw) : Number.NaN;
          if (Number.isFinite(seconds) && seconds >= 0) error.retryAfterMs = Math.min(seconds * 1000, 5_000);
        }
        settle(() => reject(error));
      }
    };
    xhr.onerror = () => settle(() => reject(new ApiError({ status: 0, body: "network" })));
    xhr.onabort = () => settle(() => reject(new ApiError({ status: 0, body: "aborted" })));
    xhr.send(body);
  });
}

export function uploadChunkComplete(fileId: string, signal?: AbortSignal) {
  return request<{ state: string }>(`/files/${fileId}/upload-chunks/complete`, {
    method: "POST",
    body: {},
    ...(signal ? { signal } : {}),
  });
}
export function uploadChunkStatus(fileId: string, signal?: AbortSignal) {
  return request<UploadChunkStatus>(
    `/files/${fileId}/upload-chunks`,
    signal ? { signal, retry: false } : { retry: false },
  );
}
export function cancelChunkUpload(fileId: string, signal?: AbortSignal) {
  return request<{ state: string }>(`/files/${fileId}/upload-chunks`, {
    method: "DELETE",
    retry: false,
    ...(signal ? { signal } : {}),
  });
}

export interface ListFilesParams {
  projectId: string;
  folderId?: string | null;
  /** Only files at the project root (no parent folder). Ignored with `folderId`. */
  rootOnly?: boolean;
  /** Only path-named files under `<pathPrefix>/` — one virtual folder. */
  pathPrefix?: string;
  kind?: ProjectFileKind;
  q?: string;
  cursor?: string;
  /** Rows per page, 1–1000; the server's default page is 200. */
  limit?: number;
}

/**
 * Largest page the server returns; whole-catalog loads use it after the first
 * page to cut round trips. Mirrors `FILE_LIST_MAX_LIMIT` in
 * `worker-engine/src/shared/file-list-limits.ts` (pinned by a parity test).
 */
export const FILES_LIST_PAGE_SIZE = 1000;

export interface ListFilesRequestOptions {
  signal?: AbortSignal;
}

export async function listFiles(
  params: ListFilesParams,
  options?: ListFilesRequestOptions,
): Promise<{ files: ProjectFile[]; nextCursor: string | null }> {
  const qs = new URLSearchParams();
  if (params.folderId)
    qs.set("folder_id", params.folderId); // snake_case: API boundary (server expects folder_id)
  else if (params.rootOnly) qs.set("folder_id", "root");
  if (params.pathPrefix) qs.set("path_prefix", params.pathPrefix);
  if (params.kind) qs.set("kind", params.kind);
  if (params.q) qs.set("q", params.q);
  if (params.cursor) qs.set("cursor", params.cursor);
  if (params.limit) qs.set("limit", String(params.limit));
  const query = qs.toString();
  const path = `/projects/${params.projectId}/files${query ? `?${query}` : ""}`;
  return request<{ files: ProjectFile[]; nextCursor: string | null }>(path, {
    ...(options?.signal ? { signal: options.signal } : {}),
  });
}

/**
 * Fully paginated list of all files in a project. Follows `nextCursor`
 * until the server signals the end. Codex /review round-11 (2026-04-22)
 * flagged ProjectCanvas/ProjectPage as silently dropping rows past the
 * first 200-row page — this is the cursor-following version callers
 * should use when they need the complete set (canvas, drawer tree).
 *
 * The first page keeps the server's default size so the Files tab paints as
 * fast as before; the rest are the largest the server serves, so a big
 * project needs a fifth of the round trips. Bounded at `maxPages` (default
 * 500: one 200-row page + 499 × 1,000 rows ≈ 500,000 files) so a runaway cursor chain can't
 * hang the UI on a pathological project; a cursor that repeats is that
 * runaway and fails at once. If the bound is exhausted before the server
 * terminates the cursor chain, the helper fails closed instead of returning
 * an incomplete catalog. One extra empty page may confirm completion: the
 * API emits a cursor for every full page, even when it contains the last file.
 * `onProgress`, when provided, receives a new cumulative snapshot after
 * every page so callers can render early pages while pagination continues.
 */
export async function listAllFiles(
  params: Omit<ListFilesParams, "cursor" | "limit">,
  maxPages = 500,
  onProgress?: (files: readonly ProjectFile[]) => void,
  options?: ListFilesRequestOptions,
): Promise<ProjectFile[]> {
  const files: ProjectFile[] = [];
  const pageParams: ListFilesParams = { ...params, limit: FILES_LIST_PAGE_SIZE };
  // Only the first page is fetched without a cursor, at the server's default size.
  let cursor: string | undefined;
  for (let i = 0; i <= maxPages; i++) {
    options?.signal?.throwIfAborted();
    const page = await listFiles(cursor ? { ...pageParams, cursor } : params, options);
    if (i === maxPages && (page.files.length > 0 || page.nextCursor)) {
      throw new Error("files_pagination_limit_exceeded");
    }
    if (page.nextCursor && page.nextCursor === cursor) throw new Error("files_pagination_cursor_repeated");
    files.push(...page.files);
    onProgress?.([...files]);
    if (!page.nextCursor) return files;
    cursor = page.nextCursor;
  }
  return files;
}

export interface ProjectFileDeletionReceipt {
  deletedAt: string;
}

async function withRateLimitRetry<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (
        !(error instanceof ApiError) ||
        error.status !== 429 ||
        attempt >= 2 ||
        error.retryAfterMs === undefined ||
        error.retryAfterMs > 60_000
      )
        throw error;
      await new Promise<void>((resolve) => globalThis.setTimeout(resolve, error.retryAfterMs));
    }
  }
}

export async function deleteFile(fileId: string): Promise<ProjectFileDeletionReceipt> {
  // File deletion is idempotent. Honor the existing minute-long mutation
  // window without changing its limit or retrying unrelated client errors.
  return withRateLimitRetry(() =>
    request<ProjectFileDeletionReceipt>(`/files/${fileId}?recoverable_receipt=1`, { method: "DELETE" }),
  );
}

export async function restoreFile(fileId: string, expectedDeletedAt: string): Promise<ProjectFile> {
  const { file } = await withRateLimitRetry(() =>
    request<{ file: ProjectFile }>(`/files/${fileId}/restore`, {
      method: "POST",
      body: { expectedDeletedAt },
    }),
  );
  return file;
}

/** Backward-compatible authorized metadata lookup for an existing project file. */
export async function getFile(fileId: string, options?: { signal?: AbortSignal }): Promise<ProjectFile> {
  const { file } = await request<{ file: ProjectFile }>(`/files/${fileId}`, {
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  return file;
}

export interface UpdateFileInput {
  name?: string;
  purpose?: string | null;
  agentContext?: string | null;
  labels?: string[];
  parentFolderId?: string | null;
}

export async function updateFile(fileId: string, patch: UpdateFileInput): Promise<ProjectFile> {
  const { file } = await request<{ file: ProjectFile }>(`/files/${fileId}`, {
    method: "PATCH",
    body: patch as unknown as Record<string, unknown>,
  });
  return file;
}

/** `streamUrl` lets a caller read one pinned version instead of whatever is current. */
export async function fetchFileText(fileId: string, streamUrl = buildStreamUrl(fileId)): Promise<string> {
  const headers: Record<string, string> = {};
  const token = localStorage.getItem(STORAGE_KEYS.authToken);
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(streamUrl, { credentials: "include", headers });
  if (!res.ok) {
    throw new ApiError({ status: res.status, body: await res.json().catch(() => null) });
  }
  return res.text();
}

export interface FetchFileTextPreviewOptions {
  /** Authoritative `project_files.size_bytes` value returned by `getFile`. */
  sizeBytes: ProjectFile["sizeBytes"];
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface FileTextPreview {
  text: string;
  truncated: boolean;
}

function parseNonNegativeSafeInteger(value: number | string | null, field: string): number {
  const normalized =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^(?:0|[1-9]\d*)$/.test(value)
        ? Number(value)
        : Number.NaN;
  if (!Number.isSafeInteger(normalized) || normalized < 0) {
    throw new Error(`file_text_preview_invalid_${field}`);
  }
  return normalized;
}

function parsePositiveSafeInteger(value: number, field: string): number {
  if (
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    (field === "maxBytes" && value > PROMPT_ATTACHMENT_TEXT_PREVIEW_MAX_BYTES)
  ) {
    throw new Error(`file_text_preview_invalid_${field}`);
  }
  return value;
}

function contentRangeTotal(value: string | null): number | null {
  const match = value?.match(/^bytes\s+\d+-\d+\/(\d+)$/i);
  if (!match?.[1]) return null;
  const total = Number(match[1]);
  return Number.isSafeInteger(total) && total >= 0 ? total : null;
}

/**
 * Fetches a same-origin, authenticated byte prefix for escaped source
 * preview. The retained byte accumulator never exceeds `maxBytes + 1`, even
 * if an intermediary ignores Range and returns the full file.
 */
export async function fetchFileTextPreview(
  fileId: string,
  options: FetchFileTextPreviewOptions,
): Promise<FileTextPreview> {
  const sizeBytes = parseNonNegativeSafeInteger(options.sizeBytes, "sizeBytes");
  const maxBytes = parsePositiveSafeInteger(options.maxBytes ?? PROMPT_ATTACHMENT_TEXT_PREVIEW_MAX_BYTES, "maxBytes");
  options.signal?.throwIfAborted();

  if (sizeBytes === 0) return { text: "", truncated: false };

  const previewBytes = Math.min(sizeBytes, maxBytes);
  const headers = new Headers({ Range: `bytes=0-${previewBytes - 1}` });
  const token = localStorage.getItem(STORAGE_KEYS.authToken);
  if (token) headers.set("Authorization", `Bearer ${token}`);

  const res = await fetch(`/api/files/${fileId}/stream`, {
    credentials: "include",
    headers,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!res.ok) {
    throw new ApiError({ status: res.status, body: await res.json().catch(() => null) });
  }
  if (!res.body) throw new Error("file_text_preview_stream_body_missing");

  const reader = res.body.getReader();
  const retainedChunks: Uint8Array[] = [];
  const probeLimit = previewBytes + 1;
  let retainedLength = 0;
  let hasExtraByte = false;

  try {
    while (retainedLength < probeLimit) {
      options.signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;

      const remaining = probeLimit - retainedLength;
      // `slice` copies the retained prefix; `subarray` would keep an ignored
      // Range response's potentially huge backing ArrayBuffer alive.
      const retained = value.byteLength > remaining ? value.slice(0, remaining) : value;
      retainedChunks.push(retained);
      retainedLength += retained.byteLength;

      if (value.byteLength > remaining || retainedLength > previewBytes) {
        hasExtraByte = true;
        await reader.cancel();
        break;
      }

      // A compliant 206 response cannot contain bytes beyond the requested
      // closed range, so there is no need to wait for another network chunk.
      if (res.status === 206 && retainedLength === previewBytes) {
        await reader.cancel();
        break;
      }
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw error;
  }

  const displayLength = Math.min(retainedLength, previewBytes);
  const bytes = new Uint8Array(displayLength);
  let offset = 0;
  for (const chunk of retainedChunks) {
    if (offset >= displayLength) break;
    const retained = chunk.subarray(0, displayLength - offset);
    bytes.set(retained, offset);
    offset += retained.byteLength;
  }

  const rangeTotal = contentRangeTotal(res.headers.get("Content-Range"));
  return {
    text: decodeCompleteUtf8(bytes),
    truncated: sizeBytes > previewBytes || (rangeTotal !== null && rangeTotal > previewBytes) || hasExtraByte,
  };
}

export async function saveFileText(fileId: string, content: string, currentVersionId: string): Promise<ProjectFile> {
  const { file } = await request<{ file: ProjectFile }>(`/files/${fileId}/text-save`, {
    method: "POST",
    headers: { "If-Match": currentVersionId },
    body: { content },
  });
  return file;
}

/**
 * Absolute path (not origin-qualified) that the browser can GET directly.
 *
 * These URLs land in `<a href download>`, `<img src>`, `<video src>` and
 * `<iframe src>`, so they never carry the session token: a link can be copied
 * or opened in a new tab, and a page served from it can read its own URL.
 * Those browser-native requests authenticate with the httpOnly session
 * cookie; fetch() callers also send the `Authorization` header.
 */
export function buildDownloadUrl(fileId: string): string {
  return `/api/files/${fileId}/download`;
}

export function buildStreamUrl(fileId: string): string {
  return `/api/files/${fileId}/stream`;
}

export interface FigmaFrameSummary {
  id: string;
  name: string;
  path: string;
  thumbnailUrl?: string | null;
}

/**
 * URL for the cached Figma frame preview bytes. `nodeIdSafe` must be the
 * `:`-replaced-with-`-` form so the URL doesn't need percent-encoding.
 * Backend autoresolves format + scale from disk when both query params are
 * omitted.
 *
 * Used as `<img src>`, which authenticates with the httpOnly session cookie;
 * like every file URL above it never carries the session token.
 */
export function buildFigmaFramePreviewUrl(projectId: string, fileId: string, nodeIdSafe: string): string {
  return `/api/projects/${projectId}/figma-files/${fileId}/frames/${nodeIdSafe}/preview`;
}

export interface FigmaFramesResponse {
  frames: FigmaFrameSummary[];
  source: "cache" | "fresh";
}

export async function listFigmaFrames(projectId: string, fileId: string): Promise<FigmaFramesResponse> {
  return request<FigmaFramesResponse>(`/projects/${projectId}/figma-files/${fileId}/frames`);
}

export interface FigmaRefreshResponse {
  frames: FigmaFrameSummary[];
  assetsCleared: number;
  source: "fresh";
}

export async function refreshFigmaFile(projectId: string, fileId: string): Promise<FigmaRefreshResponse> {
  return request<FigmaRefreshResponse>(`/projects/${projectId}/figma-files/${fileId}/refresh`, {
    method: "POST",
  });
}

/** What the archive endpoint reported about the selection it just packed. */
export interface ProjectFilesArchiveResult {
  /** Files actually written into the archive. */
  fileCount: number;
  /** Selected rows that had no bytes — links, unfinished uploads, read failures. */
  skippedCount: number;
  filename: string;
}

/**
 * Download a multi-selection of files and folders as one `.zip`.
 *
 * Deliberately not `request()`: that parses the body as JSON and converts case,
 * and this body is the archive. The raw fetch mirrors `downloadExportFile` —
 * `credentials: "include"` plus the bearer header, because an anchor on a bare
 * URL carries neither.
 *
 * On failure the server's own sentence is preserved by throwing an `ApiError`
 * with the parsed body, so `describeProjectFilesError` can surface "the
 * download limit is 250 MB" instead of a bare `HTTP 413`.
 */
export async function downloadProjectFilesArchive(args: {
  projectId: string;
  fileIds: readonly string[];
  folderIds: readonly string[];
  signal?: AbortSignal;
}): Promise<ProjectFilesArchiveResult> {
  const { projectId, fileIds, folderIds, signal } = args;
  const token = typeof localStorage !== "undefined" ? localStorage.getItem(STORAGE_KEYS.authToken) : null;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  // No `?access_token=` here: this is a fetch, not an anchor navigation, so the
  // credential belongs in the header where it cannot leak into a server log.
  const res = await fetch(`${API_BASE}/projects/${projectId}/files/archive`, {
    method: "POST",
    credentials: "include",
    headers,
    body: JSON.stringify({ file_ids: [...fileIds], folder_ids: [...folderIds] }),
    ...(signal ? { signal } : {}),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = text || undefined;
    }
    throw new ApiError({ status: res.status, body });
  }

  const blob = await res.blob();
  const filename = filenameFromContentDisposition(res.headers.get("Content-Disposition")) ?? "project-files.zip";
  saveBlobAsFile(blob, filename);

  // Cross-origin shells only see these when the worker lists them in
  // `Access-Control-Expose-Headers`; a missing header reads as 0, never as a
  // wrong count.
  return {
    fileCount: Number(res.headers.get("X-Archive-File-Count") ?? 0) || 0,
    skippedCount: Number(res.headers.get("X-Archive-Skipped-Count") ?? 0) || 0,
    filename,
  };
}
