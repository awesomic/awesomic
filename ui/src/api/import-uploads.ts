/**
 * Import-uploads API wrapper — Feature 08, PR2 D5/D6 (3-phase upload).
 *
 * Mirrors backend `routes/import-uploads.ts`. Three calls per code-folder
 * import:
 *
 *   1. `initImportUpload(importId)` — confirms the row is `pending` and
 *      creates `_imports/{id}/`. Idempotent: an already-ready row returns
 *      `{ alreadyReady: true }`.
 *   2. `uploadImportFile(importId, path, blob)` — streams bytes to
 *      `_imports/{id}/<encodedPath>` via PUT. `<encodedPath>` keeps slashes
 *      between segments but `encodeURIComponent`s each segment so unicode +
 *      special characters survive the round-trip without becoming a path
 *      traversal vector.
 *   3. `completeImportUpload(importId)` — server walks the dir, sums bytes,
 *      flips status='ready'.
 *
 * pattern-skip (AGENTS.md § Conditional gotchas): the PUT bytes call uses a manual
 * `fetch()` instead of `request()` because the body is a `Blob` / `File`
 * stream and the response is a tiny JSON ack — the shared transport's
 * camel↔snake / schema / retry-with-idempotency machinery is the wrong
 * shape for "send these bytes once."
 */

import { STORAGE_KEYS } from "../lib/storage-keys";
import { ApiError, request } from "./client";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

/** Tokeniser that mirrors `client.ts.localStorage.getItem(STORAGE_KEYS.authToken)`. */
function authHeader(): Record<string, string> {
  const token = localStorage.getItem(STORAGE_KEYS.authToken);
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/**
 * Encode a relative path for a URL. Each segment is `encodeURIComponent`'d
 * so a filename like `say "hello".ts` survives intact, but the segment
 * separators (`/`) stay as path separators on the wire — the server's
 * `extractRelPath` then `decodeURIComponent`s the whole tail and feeds it
 * to `resolveImportFilePath` which is the authoritative traversal guard.
 */
export function encodeImportPath(relPath: string): string {
  return relPath
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export interface ImportUploadInitResponse {
  ok?: boolean;
  alreadyReady?: boolean;
}

export interface ImportUploadCompleteResponse {
  ok?: boolean;
  alreadyReady?: boolean;
  sizeBytes?: number;
  /** "ready" | "failed" once the row settles; absent on `alreadyReady` replays. */
  status?: "ready" | "failed";
  /** Set when the server detects manifest-vs-disk mismatch and demotes the row. */
  missingCount?: number;
  manifestCount?: number;
  missingPaths?: string[];
}

/** Phase 1: probe + create the destination directory. */
export async function initImportUpload(importId: string): Promise<ImportUploadInitResponse> {
  return await request<ImportUploadInitResponse>(`/uploads/imports/${importId}/init`, {
    method: "POST",
    body: {},
  });
}

/** Phase 2: stream a single file's bytes. Manual fetch (see file-level comment). */
export async function uploadImportFile(
  importId: string,
  relPath: string,
  blob: Blob,
  options?: { signal?: AbortSignal },
): Promise<{ bytes: number }> {
  const encoded = encodeImportPath(relPath);
  const url = `${API_BASE}/uploads/imports/${importId}/${encoded}`;
  // Content-Length is a forbidden header on browser `fetch` — the
  // browser sets it automatically from `body`, and any manual value is
  // silently dropped (see Fetch spec § "forbidden header name"). The
  // backend reads `req.headers["content-length"]` from the actual
  // wire frame plus enforces streamed bytes against the per-import cap,
  // so we don't need to forward a UI-claimed size.
  const headers: Record<string, string> = {
    ...authHeader(),
    "Content-Type": blob.type || "application/octet-stream",
  };
  const res = await fetch(url, {
    method: "PUT",
    body: blob,
    credentials: "include",
    headers,
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => null);
    throw new ApiError({ status: res.status, body: errBody });
  }
  const json = (await res.json().catch(() => ({}))) as { bytes?: number };
  return { bytes: json.bytes ?? blob.size };
}

/** Phase 3: server tallies bytes on disk and flips the row to ready. */
export async function completeImportUpload(importId: string): Promise<ImportUploadCompleteResponse> {
  return await request<ImportUploadCompleteResponse>(`/uploads/imports/${importId}/complete`, {
    method: "POST",
    body: {},
  });
}
