import { type RefObject, useEffect, useLayoutEffect, useState } from "react";
import type { ProjectFile } from "../../api/files";
import type { ProjectFolder } from "../../api/folders";
import { AgentPreviewAssetUnavailableError, previewUnavailableMessage } from "../../lib/agent-preview-assets";
import { attachLazyPreviewAssetBridge } from "../../lib/agent-preview-lazy-assets";
import { buildArtifactPreviewFetchInit } from "../../lib/artifact-preview-html";
import { blobToDataUrl } from "../../lib/blob-to-data-url";
import {
  type GeneratedArtifactPreviewDocument,
  loadFirstPreviewableDocument,
} from "../../lib/generated-artifact-preview-document";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import { useFoldersStore } from "../../stores/folders-store";

const EMPTY_FOLDERS: readonly ProjectFolder[] = [];

export const GENERATED_ARTIFACT_IMAGE_MAX_BYTES = 25 * 1024 * 1024;
export const GENERATED_ARTIFACT_IMAGE_TIMEOUT_MS = 15_000;

interface GeneratedArtifactPreviewContentInput {
  file: ProjectFile;
  /** The WHOLE project's files. Required: see GeneratedArtifactPreviewProps. */
  assetFiles: readonly ProjectFile[];
  artifactPreviewSrc: string | null;
  streamSrc: string;
  imageSrcUrl: string;
  isImage: boolean;
  isVideo: boolean;
  /** Audio streams into a native player, so no document is loaded for it. */
  isAudio: boolean;
  isSvg: boolean;
  onDocumentLoadStart(): void;
  /** The frame that mounts `srcDoc`; its deferred media are served through it. */
  frameRef: RefObject<HTMLIFrameElement | null>;
}

export function useGeneratedArtifactPreviewContent(input: GeneratedArtifactPreviewContentInput) {
  const {
    file,
    assetFiles,
    artifactPreviewSrc,
    streamSrc,
    imageSrcUrl,
    isImage,
    isVideo,
    isAudio,
    isSvg,
    onDocumentLoadStart,
    frameRef,
  } = input;
  const [preparedDocument, setPreparedDocument] = useState<GeneratedArtifactPreviewDocument | null>(null);
  const [imageSrc, setImageSrc] = useState<string | null>(null);
  const [imageError, setImageError] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [retryEpoch, setRetryEpoch] = useState(0);
  // The page's own folder chain is the authoritative half of the asset-ref
  // path rule (a folder rename updates it; the `sourcePath` stamp does not).
  // Empty until the project's folders are cached, which degrades resolution to
  // the stamp rather than failing.
  const projectFolders = useFoldersStore((state) => state.byProject[file.projectId]) ?? EMPTY_FOLDERS;

  useEffect(() => {
    void retryEpoch;
    if (isImage || isVideo || isAudio) return;
    let cancelled = false;
    const controller = new AbortController();
    onDocumentLoadStart();
    setPreparedDocument(null);
    setPreviewError(null);
    const fetchInit = viewerFetchInit(controller.signal);
    const urls = artifactPreviewSrc && artifactPreviewSrc !== streamSrc ? [artifactPreviewSrc, streamSrc] : [streamSrc];
    void loadFirstPreviewableDocument(urls, file, assetFiles, projectFolders, fetchInit)
      .then((nextDocument) => {
        if (cancelled) return;
        setPreparedDocument(nextDocument);
        setPreviewError(nextDocument ? null : "Preview content could not be prepared safely. Retry the preview.");
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setPreviewError(
          cause instanceof AgentPreviewAssetUnavailableError
            ? previewUnavailableMessage(cause.reason)
            : "Preview content could not be prepared safely. Retry the preview.",
        );
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    artifactPreviewSrc,
    assetFiles,
    file,
    isAudio,
    isImage,
    isVideo,
    onDocumentLoadStart,
    projectFolders,
    retryEpoch,
    streamSrc,
  ]);

  useLayoutEffect(() => {
    const iframe = frameRef.current;
    if (!iframe || !preparedDocument?.documentNonce) return;
    return attachLazyPreviewAssetBridge({
      iframe,
      documentNonce: preparedDocument.documentNonce,
      assets: preparedDocument.lazyAssets,
      fetchInit: viewerFetchInit(),
    });
  }, [preparedDocument, frameRef]);

  useEffect(() => {
    void retryEpoch;
    if (!imageSrcUrl || !isImage) return;
    let cancelled = false;
    const controller = new AbortController();
    setImageSrc(null);
    setImageError(false);
    fetchBoundedArtifactImageDataUrl(
      imageSrcUrl,
      viewerFetchInit(controller.signal),
      isSvg ? "image/svg+xml" : undefined,
    )
      .then((dataUrl) => {
        if (!cancelled) {
          setImageSrc(dataUrl);
          setImageError(dataUrl === null);
        }
      })
      .catch(() => {
        if (!cancelled) setImageError(true);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [imageSrcUrl, isImage, isSvg, retryEpoch]);

  return {
    srcDoc: preparedDocument?.srcDoc ?? null,
    imageSrc,
    imageError,
    previewError,
    retry: () => setRetryEpoch((value) => value + 1),
  };
}

function viewerFetchInit(signal?: AbortSignal): RequestInit {
  const token = localStorage.getItem(STORAGE_KEYS.authToken);
  return { ...buildArtifactPreviewFetchInit(token), ...(signal ? { signal } : {}) };
}

export async function fetchBoundedArtifactImageDataUrl(
  url: string,
  init: RequestInit,
  mimeType?: string,
  limits: { maxBytes?: number; timeoutMs?: number } = {},
): Promise<string | null> {
  const maxBytes = limits.maxBytes ?? GENERATED_ARTIFACT_IMAGE_MAX_BYTES;
  const timeoutMs = limits.timeoutMs ?? GENERATED_ARTIFACT_IMAGE_TIMEOUT_MS;
  const controller = new AbortController();
  const abort = () => controller.abort();
  init.signal?.addEventListener("abort", abort, { once: true });
  const timeoutId = setTimeout(abort, timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    if (!response.ok) return null;
    const declaredBytes = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) throw new Error("preview_image_too_large");
    const bytes = await readBoundedResponseBytes(response, maxBytes);
    const contentType = mimeType ?? response.headers.get("content-type");
    return blobToDataUrl(contentType ? new Blob([bytes], { type: contentType }) : new Blob([bytes]), mimeType);
  } catch (error) {
    controller.abort();
    throw error;
  } finally {
    clearTimeout(timeoutId);
    init.signal?.removeEventListener("abort", abort);
  }
}

async function readBoundedResponseBytes(response: Response, maxBytes: number): Promise<ArrayBuffer> {
  const reader = response.body?.getReader();
  if (!reader) return new ArrayBuffer(0);
  const parts: Uint8Array[] = [];
  let byteLength = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > maxBytes) throw new Error("preview_image_too_large");
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const buffer = new ArrayBuffer(byteLength);
  const bytes = new Uint8Array(buffer);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return buffer;
}
