import type { ProjectFile } from "@/api/files";
import { DesignMdTile } from "./DesignMdTile";
import { FileTile } from "./FileTile";
import { GeneratedArtifactTile } from "./GeneratedArtifactTile";
import { LinkTile } from "./LinkTile";
import { VideoTile } from "./VideoTile";

/**
 * Picks the right tile for a file's kind. One place so FileLayer,
 * FolderLayer, and any Sprint 3 signature surface agree.
 *
 * `kind='generated_artifact'` renders the copied HTML file inline. Project
 * Canvas treats it like a file tile; full generation navigation is owned by
 * the list view.
 */

export interface TileRouterProps {
  file: ProjectFile;
  /** The WHOLE project's files, not the level this tile sits on. Required: a
   *  page in a folder legitimately references `../images/logo.png`, and a list
   *  that cannot answer the ref is fatal, not degraded (#2040). */
  assetFiles: readonly ProjectFile[];
  onGeneratedArtifactHeightChange?: ((fileId: string, height: number) => void) | undefined;
  previewFit?: "cover" | "contain" | undefined;
  generatedArtifactFitMode?: "auto-height" | "fill" | undefined;
  className?: string | undefined;
}

export function TileRouter({
  file,
  assetFiles,
  onGeneratedArtifactHeightChange,
  previewFit,
  generatedArtifactFitMode,
  className,
}: TileRouterProps) {
  switch (file.kind) {
    case "link":
      return <LinkTile file={file} {...(className ? { className } : {})} />;
    case "video":
      return <VideoTile file={file} {...(className ? { className } : {})} />;
    case "design_md":
      return <DesignMdTile file={file} {...(className ? { className } : {})} />;
    case "generated_artifact":
      return (
        <GeneratedArtifactTile
          file={file}
          assetFiles={assetFiles}
          fitMode={generatedArtifactFitMode}
          onHeightChange={(height) => onGeneratedArtifactHeightChange?.(file.id, height)}
          {...(className ? { className } : {})}
        />
      );
    default:
      return (
        <FileTile
          file={file}
          assetFiles={assetFiles}
          {...(previewFit ? { previewFit } : {})}
          {...(className ? { className } : {})}
        />
      );
  }
}
