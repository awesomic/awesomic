import { type ReactElement, useEffect, useMemo, useRef, useState } from "react";
import { DownloadIcon } from "@/components/icons";
import { Button } from "@/components/ui";
import {
  AgentPreviewAssetUnavailableError,
  loadPreparedAgentPreviewHtml,
  previewUnavailableMessage,
} from "@/lib/agent-preview-assets";
import { ARTIFACT_IFRAME_SANDBOX } from "@/lib/artifact-iframe-sandbox";
import { buildArtifactPreviewFetchInit } from "@/lib/artifact-preview-html";
import { buildLegacyArtifactDownloadUrl, buildLegacyArtifactPreviewUrl } from "@/lib/legacy-artifact-url";
import { STORAGE_KEYS } from "@/lib/storage-keys";

const LEGACY_DOWNLOAD_TIMEOUT_MS = 60_000;
const LEGACY_DOWNLOAD_MAX_BYTES = 500 * 1024 * 1024;
const LEGACY_DOWNLOAD_MEMORY_FALLBACK_MAX_BYTES = 32 * 1024 * 1024;

interface LegacyArtifactPreviewProps {
  runId: string;
  phase: string;
  className?: string;
}

interface ArtifactWritableFileStream {
  abort(reason?: unknown): Promise<void>;
  close(): Promise<void>;
  write(chunk: Uint8Array): Promise<void>;
}

interface ArtifactFileHandle {
  createWritable(): Promise<ArtifactWritableFileStream>;
}

type ArtifactSavePickerWindow = Window & {
  showSaveFilePicker?: (options: { suggestedName: string }) => Promise<ArtifactFileHandle>;
};

function readToken(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEYS.authToken);
  } catch {
    return null;
  }
}

/** Legacy artifacts use the same parent-authenticated, credential-free srcDoc path as v2 previews. */
export function LegacyArtifactPreview({ runId, phase, className }: LegacyArtifactPreviewProps): ReactElement {
  const [srcDoc, setSrcDoc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retryEpoch, setRetryEpoch] = useState(0);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [downloadPending, setDownloadPending] = useState(false);
  const downloadControllerRef = useRef<AbortController | null>(null);
  const downloadObjectUrlsRef = useRef(new Set<string>());
  const urls = useMemo(
    () => ({
      preview: buildLegacyArtifactPreviewUrl(runId, phase),
      download: buildLegacyArtifactDownloadUrl(runId, phase),
    }),
    [runId, phase],
  );

  useEffect(() => {
    void retryEpoch;
    const controller = new AbortController();
    const init = { ...buildArtifactPreviewFetchInit(readToken()), signal: controller.signal };
    setSrcDoc(null);
    setError(null);
    void loadPreparedAgentPreviewHtml(urls.preview, { fetchInit: init })
      .then((html) => {
        if (!controller.signal.aborted) setSrcDoc(html);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setError(
            cause instanceof AgentPreviewAssetUnavailableError
              ? previewUnavailableMessage(cause.reason)
              : "Preview content could not be prepared safely. Retry the preview.",
          );
      });
    return () => controller.abort();
  }, [retryEpoch, urls.preview]);

  useEffect(
    () => () => {
      downloadControllerRef.current?.abort();
      downloadControllerRef.current = null;
      for (const url of downloadObjectUrlsRef.current) URL.revokeObjectURL(url);
      downloadObjectUrlsRef.current.clear();
    },
    [],
  );

  const download = async (): Promise<void> => {
    downloadControllerRef.current?.abort();
    const controller = new AbortController();
    downloadControllerRef.current = controller;
    setDownloadError(null);
    setDownloadPending(true);
    let timedOut = false;
    let writable: ArtifactWritableFileStream | null = null;
    const timeoutId = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, LEGACY_DOWNLOAD_TIMEOUT_MS);
    try {
      const picker = (window as ArtifactSavePickerWindow).showSaveFilePicker;
      if (picker) {
        const handle = await picker({ suggestedName: "artifact.zip" });
        writable = await handle.createWritable();
      }
      const response = await fetch(urls.download, {
        ...buildArtifactPreviewFetchInit(readToken()),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error("download_unavailable");
      const maxBytes = writable ? LEGACY_DOWNLOAD_MAX_BYTES : LEGACY_DOWNLOAD_MEMORY_FALLBACK_MAX_BYTES;
      const declaredBytes = Number(response.headers.get("content-length"));
      if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) throw new Error("download_too_large");
      if (writable) {
        await streamBoundedDownload(response, writable, maxBytes);
        writable = null;
      } else {
        const href = URL.createObjectURL(await readBoundedDownloadBlob(response, maxBytes));
        downloadObjectUrlsRef.current.add(href);
        triggerNativeDownload(href);
        window.setTimeout(() => {
          URL.revokeObjectURL(href);
          downloadObjectUrlsRef.current.delete(href);
        }, LEGACY_DOWNLOAD_TIMEOUT_MS);
      }
    } catch (error) {
      await writable?.abort(error).catch(() => undefined);
      if (timedOut || !(error instanceof DOMException) || error.name !== "AbortError")
        setDownloadError("Download could not be prepared. Retry the ZIP download.");
    } finally {
      window.clearTimeout(timeoutId);
      if (downloadControllerRef.current === controller) {
        setDownloadPending(false);
        downloadControllerRef.current = null;
      }
    }
  };
  const wrapClass = ["flex h-full w-full flex-col", className ?? ""].join(" ").trim();
  return (
    <div className={wrapClass}>
      <div className="flex shrink-0 items-center justify-end gap-2 border-b border-border bg-app-bg px-3 py-2">
        <Button variant="secondary" size="sm" disabled={downloadPending} onClick={() => void download()}>
          <DownloadIcon className="mr-2 size-3.5" />
          {downloadPending ? "Preparing ZIP..." : "Download ZIP"}
        </Button>
        {downloadError && (
          <Button variant="outline" size="sm" onClick={() => void download()}>
            Retry download
          </Button>
        )}
      </div>
      {srcDoc ? (
        <iframe
          title="Legacy generation preview"
          srcDoc={srcDoc}
          className="h-full w-full flex-1 border-0 bg-app-bg"
          referrerPolicy="no-referrer"
          sandbox={ARTIFACT_IFRAME_SANDBOX}
        />
      ) : (
        <div className="flex h-full flex-col items-center justify-center gap-3 text-xs text-muted-foreground">
          <span>{error ?? "Loading preview..."}</span>
          {error && (
            <Button variant="outline" size="sm" onClick={() => setRetryEpoch((value) => value + 1)}>
              Retry
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function triggerNativeDownload(url: string): void {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "artifact.zip";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

async function streamBoundedDownload(
  response: Response,
  writable: ArtifactWritableFileStream,
  maxBytes: number,
): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("download_body_unavailable");
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("download_too_large");
      }
      // This is a browser FileSystemWritableFileStream, not an HTTP response.
      await writable.write(value); // nosemgrep: javascript.express.security.audit.xss.direct-response-write.direct-response-write
    }
    await writable.close();
  } finally {
    reader.releaseLock();
  }
}

async function readBoundedDownloadBlob(response: Response, maxBytes: number): Promise<Blob> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("download_body_unavailable");
  const chunks: ArrayBuffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("download_too_large");
      }
      const chunk = new ArrayBuffer(value.byteLength);
      new Uint8Array(chunk).set(value);
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return new Blob(chunks, { type: response.headers.get("content-type") ?? "application/zip" });
}
