import type { ReactElement } from "react";
import { usePreviewRefreshKey } from "@/hooks/use-preview-refresh-key";
import { isSvgAttachment, useSvgDataUrl } from "../../../hooks/use-svg-data-url";
import type { PreviewRendererProps } from "./renderer-utils";
import { buildFileUrl } from "./renderer-utils";

export function ImagePreview({ sessionId, path }: PreviewRendererProps): ReactElement {
  const refreshKey = usePreviewRefreshKey(path);
  const directSrc = buildFileUrl(sessionId, path, refreshKey);
  const isSvg = isSvgAttachment(null, path);
  const { src: svgSrc, failed } = useSvgDataUrl(isSvg ? directSrc : null);
  const src = isSvg ? svgSrc : directSrc;

  return (
    <div className="flex h-full w-full items-center justify-center overflow-hidden bg-canvas-bg p-2">
      {src ? (
        <img src={src} alt={path} className="max-h-full max-w-full object-contain" crossOrigin="use-credentials" />
      ) : (
        <span className="text-sm text-muted-foreground">{failed ? "Preview unavailable" : "Loading preview…"}</span>
      )}
    </div>
  );
}
