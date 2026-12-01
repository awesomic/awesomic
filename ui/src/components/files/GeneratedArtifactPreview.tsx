import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildDownloadUrl, buildStreamUrl, type ProjectFile } from "@/api/files";
import { Raster } from "@/components/files/preview-molds/Raster";
import { cn } from "@/components/ui/cn";
import { usePreviewLinkRelay } from "@/hooks/use-preview-link-relay";
import { isImageProjectFile, isSvgProjectFile } from "@/lib/canvas-layout";
import { buildFolderPathsById } from "@/lib/folder-path";
import {
  type GeneratedArtifactFitMode,
  getGeneratedArtifactViewportMetrics,
} from "@/lib/generated-artifact-preview-metrics";
import { resolveGeneratedArtifactPreviewUrl } from "@/lib/generated-artifact-url";
import { projectFilePath } from "@/lib/project-file-path";
import type { ProjectLinkRef } from "@/lib/project-html-asset-ref";
import { useFoldersStore } from "@/stores/folders-store";
import { streamedMediaKind } from "../../lib/audio-preview";
import { ARTIFACT_MEASURE_INTERVALS_MS, PREVIEW_HEIGHT_MESSAGE_TYPE } from "../../lib/preview-constants";
import { PreviewLoadState } from "../preview/PreviewLoadState";
import { StreamedMediaPreview } from "./StreamedMediaPreview";
import { useGeneratedArtifactPreviewContent } from "./use-generated-artifact-preview-content";

const DEFAULT_DESKTOP_VIEWPORT_WIDTH = 1440;
const DEFAULT_DESKTOP_DOCUMENT_HEIGHT = 900;

export interface GeneratedArtifactPreviewProps {
  file: ProjectFile;
  interactive?: boolean;
  desktopViewport?: boolean;
  desktopViewportWidth?: number;
  fitMode?: GeneratedArtifactFitMode;
  /** The WHOLE project's files, for HTML/CSS asset refs. Required, not optional:
   *  a ref this list cannot answer is fatal (the resolver returns null and
   *  `agent-preview-assets` throws), so "caller forgot" must be a compile error
   *  rather than an error card (#2040). Markdown previews ignore it. */
  assetFiles: readonly ProjectFile[];
  onViewportHeightChange?: (height: number) => void;
  showImageChrome?: boolean;
  className?: string;
  /** Opens a project file or folder the page links to; without it those links do nothing. */
  onOpenLink?: ((target: ProjectLinkRef) => void) | undefined;
}

export function GeneratedArtifactPreview({
  file,
  interactive = true,
  desktopViewport = false,
  desktopViewportWidth = DEFAULT_DESKTOP_VIEWPORT_WIDTH,
  fitMode = "auto-height",
  assetFiles,
  onViewportHeightChange,
  showImageChrome = true,
  className,
  onOpenLink,
}: GeneratedArtifactPreviewProps) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  // Links resolve against the page's own folder, by the same path rule as its assets.
  const folders = useFoldersStore((state) => state.byProject[file.projectId]);
  const pagePath = useMemo(() => projectFilePath(file, buildFolderPathsById(folders ?? [])).path, [file, folders]);
  usePreviewLinkRelay(frameRef, onOpenLink ? pagePath : null, onOpenLink);
  const shellRef = useRef<HTMLDivElement>(null);
  // Image artifacts (images/img-*.png|jpg from imagegen) are served inline by
  // GET /api/files/:id/stream with the right Content-Type. They have no HTML to
  // sandbox/measure, so render the canonical Raster mold directly — the iframe
  // text-fetch path below only knows markdown/HTML and would fall through to
  // "Preview unavailable" for binary bytes (P2-8).
  const isImage = isImageProjectFile(file);
  const mediaKind = streamedMediaKind(file);
  const isVideo = mediaKind === "video";
  const isAudio = mediaKind === "audio";
  const isSvg = isSvgProjectFile(file);
  const artifactPreviewSrc = resolveGeneratedArtifactPreviewUrl(file);
  const streamSrc = buildStreamUrl(file.id);
  const src = isImage ? (isSvg ? buildDownloadUrl(file.id) : streamSrc) : (artifactPreviewSrc ?? streamSrc);
  const [shellWidth, setShellWidth] = useState(0);
  const [shellHeight, setShellHeight] = useState(0);
  const [documentHeight, setDocumentHeight] = useState(DEFAULT_DESKTOP_DOCUMENT_HEIGHT);
  const resetDocumentHeight = useCallback(() => setDocumentHeight(DEFAULT_DESKTOP_DOCUMENT_HEIGHT), []);
  const { srcDoc, imageSrc, imageError, previewError, retry } = useGeneratedArtifactPreviewContent({
    frameRef,
    file,
    assetFiles,
    artifactPreviewSrc,
    streamSrc,
    imageSrcUrl: src,
    isImage,
    isVideo,
    isAudio,
    isSvg,
    onDocumentLoadStart: resetDocumentHeight,
  });
  const scale = desktopViewport && shellWidth > 0 ? shellWidth / desktopViewportWidth : 1;
  const scaledHeight = desktopViewport ? Math.ceil(documentHeight * scale) : undefined;
  const viewportMetrics = getGeneratedArtifactViewportMetrics({
    desktopViewport,
    fitMode,
    shellHeight,
    scale,
    documentHeight,
    scaledHeight,
  });

  useEffect(() => {
    if (!desktopViewport || !shellRef.current) return;
    const measureShell = () => {
      const rect = shellRef.current?.getBoundingClientRect();
      setShellWidth(rect?.width ?? 0);
      setShellHeight(rect?.height ?? 0);
    };
    measureShell();
    const observer = new ResizeObserver(measureShell);
    observer.observe(shellRef.current);
    return () => observer.disconnect();
  }, [desktopViewport]);

  useEffect(() => {
    // Images render via Raster, not the measured iframe — their reported height
    // would be the meaningless DEFAULT_DESKTOP_DOCUMENT_HEIGHT. Let the consumer
    // fall back to FOLDER_GENERATED_CARD_H instead.
    if (isImage || isVideo || isAudio || viewportMetrics.reportedHeight === null) return;
    onViewportHeightChange?.(viewportMetrics.reportedHeight);
  }, [isImage, isVideo, isAudio, viewportMetrics.reportedHeight, onViewportHeightChange]);

  const measureDocument = useCallback(() => {
    if (!viewportMetrics.shouldMeasureDocument) return;
    let doc: Document | null | undefined;
    try {
      doc = frameRef.current?.contentDocument;
    } catch {
      return;
    }
    if (!doc) return;
    const body = doc.body;
    const root = doc.documentElement;
    const measuredHeight = Math.max(
      body?.scrollHeight ?? 0,
      body?.offsetHeight ?? 0,
      root?.clientHeight ?? 0,
      root?.scrollHeight ?? 0,
      root?.offsetHeight ?? 0,
    );
    const nextHeight = measuredHeight > 0 ? measuredHeight : DEFAULT_DESKTOP_DOCUMENT_HEIGHT;
    setDocumentHeight(Math.ceil(nextHeight));
  }, [viewportMetrics.shouldMeasureDocument]);

  useEffect(() => {
    if (!srcDoc || !viewportMetrics.shouldMeasureDocument) return;
    const frame = frameRef.current;
    if (!frame) return;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow) return;
      const data = event.data as { type?: unknown; height?: unknown };
      if (data.type !== PREVIEW_HEIGHT_MESSAGE_TYPE || typeof data.height !== "number") return;
      if (!Number.isFinite(data.height) || data.height <= 0) return;
      setDocumentHeight(Math.ceil(data.height));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [viewportMetrics.shouldMeasureDocument, srcDoc]);

  useEffect(() => {
    if (!viewportMetrics.shouldMeasureDocument) return;
    const frame = frameRef.current;
    if (!frame) return;
    const onLoad = () => {
      measureDocument();
      let doc: Document | null;
      try {
        doc = frame.contentDocument;
      } catch {
        return undefined;
      }
      if (!doc) return;
      const observer = new ResizeObserver(measureDocument);
      if (doc.documentElement) observer.observe(doc.documentElement);
      if (doc.body) observer.observe(doc.body);
      const timers = ARTIFACT_MEASURE_INTERVALS_MS.map((ms) => window.setTimeout(measureDocument, ms));
      frame.dataset.generatedPreviewObserver = "active";
      return () => {
        observer.disconnect();
        for (const timer of timers) window.clearTimeout(timer);
      };
    };
    let cleanup: (() => void) | undefined;
    const handleLoad = () => {
      cleanup?.();
      cleanup = onLoad();
    };
    frame.addEventListener("load", handleLoad);
    try {
      if (frame.contentDocument?.readyState === "complete") handleLoad();
    } catch {
      // Opaque-origin srcDoc previews report height via postMessage instead.
    }
    return () => {
      frame.removeEventListener("load", handleLoad);
      cleanup?.();
    };
  }, [viewportMetrics.shouldMeasureDocument, measureDocument]);

  if (isImage) {
    if (!imageSrc) {
      return (
        <div className={cn("size-full min-h-32 bg-card text-xs text-text-muted", className)}>
          <PreviewLoadState
            error={imageError ? "Image unavailable." : null}
            onRetry={retry}
            loadingLabel="Loading image..."
          />
        </div>
      );
    }
    return (
      <Raster
        src={imageSrc}
        alt={file.name}
        {...(showImageChrome ? { filename: file.name } : {})}
        fit="contain"
        showTint={showImageChrome}
        hoverShadow={showImageChrome}
        className={cn("size-full", className)}
      />
    );
  }

  if (mediaKind) {
    return <StreamedMediaPreview file={file} showChrome={showImageChrome} className={cn("size-full", className)} />;
  }

  return (
    <div
      ref={shellRef}
      className={cn("overflow-hidden rounded-md border border-border bg-white", className)}
      style={
        fitMode === "fill"
          ? { height: "100%" }
          : desktopViewport && scaledHeight !== undefined
            ? { height: scaledHeight }
            : undefined
      }
    >
      {srcDoc ? (
        <iframe
          ref={frameRef}
          srcDoc={srcDoc}
          title={file.name}
          loading="lazy"
          sandbox="allow-scripts"
          className={cn("block border-0 bg-white", !interactive && "pointer-events-none")}
          style={
            desktopViewport
              ? {
                  width: desktopViewportWidth,
                  height: viewportMetrics.iframeHeight,
                  transform: `scale(${scale})`,
                  transformOrigin: "top left",
                }
              : { width: "100%", height: "100%" }
          }
        />
      ) : (
        <div className="size-full min-h-32 bg-card text-xs text-text-muted">
          <PreviewLoadState error={previewError} onRetry={retry} />
        </div>
      )}
    </div>
  );
}
