import { useState } from "react";
import { buildFigmaFramePreviewUrl, type ProjectFile } from "@/api/files";
import { cn } from "@/components/ui/cn";
import { readFigmaFrameVirtualMeta } from "@/lib/figma-virtual-files";

export interface FigmaFrameTileProps {
  file: ProjectFile;
  className?: string;
}

/**
 * Figma frame tile: thumbnail + name.
 *
 * Inert by design — the tile is a visual reference for the agent. Users
 * direct generation by typing in the chat (e.g. "use the Logo frame"); the
 * agent picks the right asset via figma_list_frames + figma_export_frame.
 * The earlier "click to pin into chat" affordance was dropped 2026-05-17
 * because the chat zone is being rebuilt and the pin flow no longer fits.
 */
export function FigmaFrameTile({ file, className }: FigmaFrameTileProps) {
  const meta = readFigmaFrameVirtualMeta(file);
  const [imgFailed, setImgFailed] = useState(false);

  if (!meta) return null;

  const previewSrc = meta.thumbnailUrl ?? buildFigmaFramePreviewUrl(file.projectId, meta.parentFileId, meta.nodeIdSafe);

  return (
    <div
      title={meta.framePath}
      className={cn(
        "flex h-full w-full flex-col overflow-hidden rounded-md border border-border bg-muted text-left transition-shadow hover:shadow-soft",
        className,
      )}
    >
      <div className="relative flex flex-1 items-center justify-center overflow-hidden bg-card">
        {imgFailed ? (
          <div className="flex flex-col items-center gap-1 px-3 text-center text-xs text-muted-foreground">
            <span className="font-medium uppercase tracking-wide">No preview cached</span>
            <span className="opacity-70">Generate to load</span>
          </div>
        ) : (
          <img
            src={previewSrc}
            alt={meta.frameName}
            onError={() => setImgFailed(true)}
            draggable={false}
            className="h-full w-full object-contain"
          />
        )}
      </div>
      <div className="flex items-center gap-1 border-t border-border bg-muted px-2 py-1.5">
        <span className="truncate text-xs font-medium text-foreground">{meta.frameName}</span>
      </div>
    </div>
  );
}
