export type GeneratedArtifactFitMode = "auto-height" | "fill";

export function getGeneratedArtifactViewportMetrics({
  desktopViewport,
  fitMode,
  shellHeight,
  scale,
  documentHeight,
  scaledHeight,
}: {
  desktopViewport: boolean;
  fitMode: GeneratedArtifactFitMode;
  shellHeight: number;
  scale: number;
  documentHeight: number;
  scaledHeight: number | undefined;
}): { iframeHeight: number; reportedHeight: number | null; shouldMeasureDocument: boolean } {
  const shouldMeasureDocument = desktopViewport && fitMode === "auto-height";
  const iframeHeight =
    desktopViewport && fitMode === "fill" && shellHeight > 0 && scale > 0
      ? Math.max(1, Math.ceil(shellHeight / scale))
      : documentHeight;
  const reportedHeight =
    desktopViewport && fitMode === "auto-height" && scaledHeight !== undefined ? scaledHeight : null;
  return { iframeHeight, reportedHeight, shouldMeasureDocument };
}
