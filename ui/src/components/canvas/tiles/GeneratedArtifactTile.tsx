import type { ProjectFile } from "@/api/files";
import { GeneratedArtifactPreview } from "@/components/files/GeneratedArtifactPreview";
import { Badge } from "@/components/ui";
import { cn } from "@/components/ui/cn";

export interface GeneratedArtifactTileProps {
  file: ProjectFile;
  /** The WHOLE project's files, for the page's asset refs. Required: see
   *  GeneratedArtifactPreviewProps (#2040). */
  assetFiles: readonly ProjectFile[];
  fitMode?: "auto-height" | "fill" | undefined;
  onHeightChange?: ((height: number) => void) | undefined;
  className?: string | undefined;
}

const FOOTER_HEIGHT = 34;

export function GeneratedArtifactTile({
  file,
  assetFiles,
  fitMode = "auto-height",
  onHeightChange,
  className,
}: GeneratedArtifactTileProps) {
  return (
    <article
      data-testid="generated-artifact-tile"
      className={cn("group flex flex-col overflow-hidden rounded-md border border-border bg-white", className)}
    >
      <GeneratedArtifactPreview
        file={file}
        assetFiles={assetFiles}
        interactive={false}
        desktopViewport
        fitMode={fitMode}
        onViewportHeightChange={(height) => onHeightChange?.(height + FOOTER_HEIGHT)}
        className={cn("rounded-none border-0", fitMode === "fill" ? "min-h-0 flex-1" : "shrink-0")}
      />
      <div className="pointer-events-none flex h-8 shrink-0 items-center gap-2 border-t border-border bg-card px-2">
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">{file.name}</span>
        <Badge variant="secondary" className="px-1.5 py-0.5 text-[10px] tracking-wide uppercase">
          Generated
        </Badge>
      </div>
    </article>
  );
}
