import type { ProjectFile } from "@/api/files";
import { FigmaFileTile } from "@/components/canvas/tiles/FigmaFileTile";
import { FigmaFrameTile } from "@/components/canvas/tiles/FigmaFrameTile";
import { LinkPreviewCard } from "@/components/files/LinkPreviewCard";
import { isVirtualFigmaFrame } from "@/lib/figma-virtual-files";

/**
 * Thin canvas wrapper. Three sub-tiles:
 *  - virtual Figma frame (Phase 4)        → FigmaFrameTile (single thumbnail)
 *  - Figma file with empty frames         → FigmaFileTile  (fallback summary)
 *  - any other link                       → LinkPreviewCard
 */

export interface LinkTileProps {
  file: ProjectFile;
  className?: string;
}

function isFigmaSource(file: ProjectFile): boolean {
  const md = file.metadata as Record<string, unknown> | null;
  return !!md && md.source === "figma";
}

export function LinkTile({ file, className }: LinkTileProps) {
  if (isVirtualFigmaFrame(file)) {
    return <FigmaFrameTile file={file} {...(className ? { className } : {})} />;
  }
  if (isFigmaSource(file)) {
    return <FigmaFileTile file={file} {...(className ? { className } : {})} />;
  }
  return <LinkPreviewCard file={file} {...(className ? { className } : {})} />;
}
