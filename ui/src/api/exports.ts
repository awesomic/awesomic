/**
 * Multi-format export client (Feature 07).
 *
 * Endpoints:
 *   POST /export/{runId}/{format}        → queue or fetch cached export
 *   GET  /export/{runId}/{format}/file   → stream the bytes (browser navigates here)
 *
 * The auto-Idempotency-Key header is set by `request()` for non-GET (one key
 * per logical click), so HTTP retries dedup but a second deliberate click
 * still hits the cache by (run_id, format, artifact_hash) on the server.
 */

import { filenameFromContentDisposition, saveBlobAsFile } from "../lib/download-files";
import { STORAGE_KEYS } from "../lib/storage-keys";
import { ApiError, request } from "./client";
import { ExportResponseSchema } from "./schemas";
import type { ExportFormat, ExportOptions, ExportResponse } from "./types";

export type { ExportFormat, ExportOptions, ExportResponse } from "./types";

export interface StartExportArgs {
  runId: string;
  format: ExportFormat;
  options?: ExportOptions;
  /** Caller-owned cancel — the export render is server-side, but the wait can be aborted. */
  signal?: AbortSignal;
}

export async function startExport(args: StartExportArgs): Promise<ExportResponse> {
  const { runId, format, options, signal } = args;
  const body = options && Object.keys(options).length > 0 ? (options as Record<string, unknown>) : {};
  return request<ExportResponse>(`/export/${runId}/${format}`, {
    method: "POST",
    body,
    schema: ExportResponseSchema,
    ...(signal ? { signal } : {}),
    // Long-running formats (PDF, PPTX, handoff) can exceed the 30s default.
    // We cap at 90s here — anything longer should stream progress via SSE
    // (commit 6) rather than block on the HTTP response.
    timeout: 90_000,
  });
}

/**
 * Build the download URL for a completed export. Browsers can navigate to
 * this URL directly (Content-Disposition: attachment is set server-side).
 * Caller is responsible for ensuring the export has been produced first
 * (i.e. POST returned status='done' OR `downloadUrl` is non-null).
 */
export function buildExportFileUrl(runId: string, format: ExportFormat): string {
  return `/api/export/${runId}/${format}/file`;
}

const PPTX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

export interface DownloadAgentSessionPresentationArgs {
  sessionId: string;
  bundleRoot: string;
  fallbackFilename: string;
  signal?: AbortSignal;
}

/** Download the current persisted V2 presentation without exposing credentials in a navigation URL. */
export async function downloadAgentSessionPresentation({
  sessionId,
  bundleRoot,
  fallbackFilename,
  signal,
}: DownloadAgentSessionPresentationArgs): Promise<{ filename: string; sizeBytes: number }> {
  const token = localStorage.getItem(STORAGE_KEYS.authToken);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(`/api/agent/sessions/${encodeURIComponent(sessionId)}/presentation-export`, {
    method: "POST",
    credentials: "include",
    headers,
    body: JSON.stringify({ bundle_root: bundleRoot }),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    let body: unknown;
    const text = await response.text().catch(() => "");
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = text || undefined;
    }
    throw new ApiError({ status: response.status, body });
  }

  const contentType = response.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== PPTX_CONTENT_TYPE) throw new Error("PowerPoint download returned an unexpected content type");
  const blob = await response.blob();
  if (blob.size === 0) throw new Error("PowerPoint download returned an empty file");
  const filename = filenameFromContentDisposition(response.headers.get("Content-Disposition")) ?? fallbackFilename;
  saveBlobAsFile(blob, filename);
  return { filename, sizeBytes: blob.size };
}

/**
 * Fetch the export bytes (with auth) and trigger a browser download.
 *
 * The server is authoritative for the filename — it knows whether the file
 * is `.pdf`, `.zip`, or `.html` based on what the renderer actually wrote
 * (multi-page PDF/HTML renderers emit `.zip` instead of `.pdf`/`.html`).
 * Caller may supply a `fallbackFilename` for the rare case where the
 * Content-Disposition header is missing.
 *
 * Anchor-click on the URL alone does NOT include the Authorization header,
 * so we fetch with credentials + bearer token, get a Blob, and click an
 * object-URL anchor. Mirrors the existing pattern in `shell/Toolbar.tsx`.
 */
export async function downloadExportFile(args: {
  runId: string;
  format: ExportFormat;
  /** Fallback when the server response carries no Content-Disposition filename. */
  fallbackFilename: string;
}): Promise<void> {
  const { runId, format, fallbackFilename } = args;
  const url = buildExportFileUrl(runId, format);
  const token = localStorage.getItem(STORAGE_KEYS.authToken);
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(url, { credentials: "include", headers });
  if (!res.ok) {
    throw new Error(`Download failed (HTTP ${res.status})`);
  }
  const filename = filenameFromContentDisposition(res.headers.get("Content-Disposition")) ?? fallbackFilename;

  const blob = await res.blob();
  saveBlobAsFile(blob, filename);
}
