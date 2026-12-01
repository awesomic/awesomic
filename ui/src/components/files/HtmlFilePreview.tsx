import type { ProjectFile } from "@/api/files";
import { GeneratedArtifactPreview } from "@/components/files/GeneratedArtifactPreview";
import { cn } from "@/components/ui/cn";
import type { ProjectLinkRef } from "@/lib/project-html-asset-ref";

export interface HtmlFilePreviewProps {
  file: ProjectFile;
  interactive?: boolean;
  /** The WHOLE project's files (not the current folder's) — a page inside a
   *  folder legitimately references `../images/logo.png`. Required: see
   *  GeneratedArtifactPreviewProps for why omitting it is fatal (#2040). */
  assetFiles: readonly ProjectFile[];
  className?: string;
  /** Show the filename caption under the frame. Off in the preview modal, where
   *  the modal header already names the file (§27 review). */
  showCaption?: boolean;
  /** Opens a project file or folder the page links to. */
  onOpenLink?: ((target: ProjectLinkRef) => void) | undefined;
}

export function HtmlFilePreview({
  file,
  interactive = false,
  assetFiles,
  className,
  showCaption = true,
  onOpenLink,
}: HtmlFilePreviewProps) {
  return (
    <figure className={cn("flex flex-col overflow-hidden rounded-md border border-border bg-white", className)}>
      <GeneratedArtifactPreview
        file={file}
        interactive={interactive}
        assetFiles={assetFiles}
        onOpenLink={onOpenLink}
        className="min-h-0 flex-1 rounded-none border-0"
      />
      {showCaption && (
        <figcaption className="shrink-0 truncate border-t border-border bg-card px-2 py-1.5 text-xs font-medium text-foreground">
          {file.name}
        </figcaption>
      )}
    </figure>
  );
}
