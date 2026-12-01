import { useCallback, useEffect, useRef, useState } from "react";
import type { ProjectFile } from "../api/files";
import {
  createUploadRateTracker,
  ETA_STALE_AFTER_MS,
  estimateUploadSecondsRemaining,
  formatUploadEta,
  sampleUploadRate,
  type UploadRateTracker,
} from "../lib/upload-eta";
import { clampTransferProgress, uploadFileToProject } from "../lib/upload-file";
import { assertUploadWithinLimit } from "../lib/upload-limits";
import { secureUuid } from "../utils/uuid";

/**
 * Drives the chunked upload lifecycle through the shared sequential coordinator.
 * Returns a `startUpload`
 * callback that receives a File, plus a reactive progress map keyed by a
 * stable upload-id (so the caller's UI can render multiple concurrent rings).
 *
 * The coordinator owns idempotency, chunk retries, and server settlement.
 *
 * RELATIVE imports per AGENTS.md § Conditional gotchas.
 */

/**
 * Extension → MIME fallback for the server's allowlist.
 *
 * `application/octet-stream` can't be the fallback because the server rejects
 * it to stop the allowlist from being neutralised. Keep in sync with
 * `ALLOWED_MIME_PREFIXES` + `ALLOWED_MIME_EXACT` in
 * `worker-engine/src/api/routes/files.ts`.
 */
const EXT_TO_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  heic: "image/heic",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  pdf: "application/pdf",
  // Adobe Illustrator: a PDF-compatible save (the default since CS) is a PDF
  // inside. Browsers report `application/postscript` or nothing; the server
  // stores it as a PDF and refuses it unless the bytes start with `%PDF`.
  ai: "application/pdf",
  zip: "application/zip",
  json: "application/json",
  html: "text/plain",
  htm: "text/plain",
  css: "text/plain",
  js: "text/plain",
  jsx: "text/plain",
  mjs: "text/plain",
  cjs: "text/plain",
  ts: "text/plain",
  tsx: "text/plain",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  fig: "application/x-figma",
};

const RENDERABLE_CODE_MIME_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "text/css",
  "text/javascript",
  "application/javascript",
  "application/x-javascript",
  "application/typescript",
  "application/x-typescript",
]);

// SVG was previously blocked here as a stored-XSS guard. It is now allowed:
// the server reject-validates SVG bytes at ingest (lib/svg-sanitize.ts) and
// only ever serves them as a download / sandboxed document, never inline. The
// set is kept (empty) so this contract — and the reason — stays visible.
const BLOCKED_MIME_TYPES = new Set<string>([]);

export function inferMimeType(file: File): string | null {
  const browserMime = file.type.toLowerCase().split(";")[0]?.trim() ?? "";
  if (BLOCKED_MIME_TYPES.has(browserMime)) return null;
  // Prefer the curated extension mapping over the browser-reported type: the OS
  // hands fonts a non-allowlisted MIME (woff → application/octet-stream or
  // application/font-woff) that the server rejects with 415, and tags .ts as
  // video/mp2t. The extension map is kept in sync with the server allowlist.
  const dot = file.name.lastIndexOf(".");
  const ext = dot >= 0 ? file.name.slice(dot + 1).toLowerCase() : "";
  const extMime = ext ? EXT_TO_MIME[ext] : undefined;
  if (extMime) return extMime;
  if (RENDERABLE_CODE_MIME_TYPES.has(browserMime)) return "text/plain";
  if (browserMime) return browserMime;
  return null;
}

/**
 * `progress` is transmitted bytes over total — what left the browser, not what
 * the server durably kept. It can move backwards on a retry, so the UI must
 * never present it as saved.
 *
 * `processing` deliberately keeps its name (nine modules consume this union)
 * but is now the *verifying* phase: the server is still deciding whether to
 * accept the file. Showing a bare 100% here was a truthfulness bug — the user
 * read it as success and could be told seconds later that the upload failed.
 */
export type UploadState =
  | { status: "queued"; file: File; progress: 0 }
  | { status: "uploading"; file: File; progress: number; etaLabel?: string | null }
  | { status: "processing"; file: File; progress: 0.99 }
  | { status: "done"; file: File; progress: 1; result: ProjectFile }
  | { status: "error"; file: File; progress: number; error: string };

export interface UseFileUploadOpts {
  projectId: string | null;
  parentFolderId?: string | null;
  onDone?: (result: ProjectFile) => void;
  onError?: (err: unknown, file: File) => void;
}

export interface StartUploadOptions {
  parentFolderId?: string | null;
}

export interface FileUploadManager {
  uploads: Record<string, UploadState>;
  startUpload: (file: File, options?: StartUploadOptions) => Promise<ProjectFile | null>;
  cancel: (id: string) => void;
  clearDone: () => void;
}

export function resolveUploadParentFolderId(
  defaultParentFolderId: string | null | undefined,
  options: StartUploadOptions | undefined,
): string | null | undefined {
  return options?.parentFolderId !== undefined ? options.parentFolderId : defaultParentFolderId;
}

export function useFileUpload({ projectId, parentFolderId, onDone, onError }: UseFileUploadOpts): FileUploadManager {
  const [uploads, setUploads] = useState<Record<string, UploadState>>({});
  // Track in-flight XHRs so we can cancel on unmount (hook doesn't own AbortController here —
  // XHR native abort is simpler and more reliable than fetch streaming abort on old Safari).
  const cancelMapRef = useRef<Record<string, () => void>>({});
  // Throughput samples live outside React state: they change on every progress
  // event and nothing renders them directly, only the derived label.
  const rateTrackersRef = useRef<Record<string, UploadRateTracker>>({});
  const etaStaleTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  const patch = useCallback((id: string, patchValue: Partial<UploadState>) => {
    setUploads((prev) => {
      const existing = prev[id];
      if (!existing) return prev;
      return { ...prev, [id]: { ...existing, ...patchValue } as UploadState };
    });
  }, []);

  const startUpload = useCallback(
    async (file: File, options?: StartUploadOptions): Promise<ProjectFile | null> => {
      if (!projectId) {
        onError?.(new Error("project_required: choose a project before uploading"), file);
        return null;
      }
      const id = secureUuid();
      const controller = new AbortController();
      const uploadParentFolderId = resolveUploadParentFolderId(parentFolderId, options);
      cancelMapRef.current[id] = () => controller.abort();
      setUploads((prev) => ({ ...prev, [id]: { status: "queued", file, progress: 0 } }));

      try {
        assertUploadWithinLimit(file);
        patch(id, { status: "uploading", progress: 0, etaLabel: null });
        rateTrackersRef.current[id] = createUploadRateTracker(Date.now());

        const clearEtaTimer = (): void => {
          const timer = etaStaleTimersRef.current[id];
          if (timer !== undefined) {
            clearTimeout(timer);
            delete etaStaleTimersRef.current[id];
          }
        };
        const armEtaTimer = (): void => {
          clearEtaTimer();
          etaStaleTimersRef.current[id] = setTimeout(() => {
            delete etaStaleTimersRef.current[id];
            patch(id, { etaLabel: null });
          }, ETA_STALE_AFTER_MS);
        };

        const result = await uploadFileToProject(projectId, file, {
          ...(uploadParentFolderId !== undefined ? { parentFolderId: uploadParentFolderId } : {}),
          signal: controller.signal,
          onProgress: (loaded, total) => {
            armEtaTimer();
            const tracker = rateTrackersRef.current[id];
            let etaLabel: string | null = null;
            if (tracker) {
              const sampled = sampleUploadRate(tracker, loaded, Date.now());
              rateTrackersRef.current[id] = sampled;
              etaLabel = formatUploadEta(estimateUploadSecondsRemaining(sampled, loaded, total));
            }
            patch(id, {
              status: "uploading",
              progress: total > 0 ? clampTransferProgress(loaded, total) / total : 0,
              etaLabel,
            });
          },
          onRetryFrom: (offset) => {
            rateTrackersRef.current[id] = createUploadRateTracker(Date.now());
            patch(id, {
              status: "uploading",
              progress: file.size > 0 ? clampTransferProgress(offset, file.size) / file.size : 0,
              etaLabel: null,
            });
          },
          onVerifying: () => patch(id, { status: "processing", progress: 0.99 }),
        });
        patch(id, { status: "done", progress: 1, result });
        onDone?.(result);
        return result;
      } catch (err) {
        if (controller.signal.aborted) {
          // Nothing to settle: the only two abort paths are `cancel()`, which
          // removes the row, and unmount, which discards the whole tray. A
          // `cancelled` state here would be unreachable in production.
          return null;
        }
        const message = err instanceof Error ? err.message : String(err);
        patch(id, { status: "error", error: message });
        onError?.(err, file);
        return null;
      } finally {
        const timer = etaStaleTimersRef.current[id];
        if (timer !== undefined) clearTimeout(timer);
        delete etaStaleTimersRef.current[id];
        delete cancelMapRef.current[id];
        delete rateTrackersRef.current[id];
      }
    },
    [projectId, parentFolderId, onDone, onError, patch],
  );

  const cancel = useCallback((id: string) => {
    cancelMapRef.current[id]?.();
    const timer = etaStaleTimersRef.current[id];
    if (timer !== undefined) clearTimeout(timer);
    delete etaStaleTimersRef.current[id];
    delete rateTrackersRef.current[id];
    setUploads((prev) => {
      const { [id]: _removed, ...rest } = prev;
      return rest;
    });
  }, []);

  const clearDone = useCallback(() => {
    setUploads((prev) => Object.fromEntries(Object.entries(prev).filter(([, v]) => v.status !== "done")));
  }, []);

  // Abort every in-flight upload when the owning component unmounts.
  // Without this, long PUTs keep running after the user navigates away,
  // waste bandwidth, and can resolve into setState-after-unmount noise
  // (Codex /review — 2026-04-22, informational #1).
  useEffect(() => {
    return () => {
      for (const abort of Object.values(cancelMapRef.current)) abort();
      cancelMapRef.current = {};
      for (const timer of Object.values(etaStaleTimersRef.current)) clearTimeout(timer);
      etaStaleTimersRef.current = {};
    };
  }, []);

  return { uploads, startUpload, cancel, clearDone };
}
