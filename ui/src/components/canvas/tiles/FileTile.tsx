import { buildDownloadUrl, type ProjectFile } from "@/api/files";
import { FontFilePreview } from "@/components/files/FontFilePreview";
import { HtmlFilePreview } from "@/components/files/HtmlFilePreview";
import { Document } from "@/components/files/preview-molds/Document";
import { Raster } from "@/components/files/preview-molds/Raster";
import { SvgRasterPreview } from "@/components/files/preview-molds/SvgRasterPreview";
import { isHtmlProjectFile, isMarkdownProjectFile, isSvgProjectFile } from "@/lib/canvas-layout";
import { isStoredFontFile } from "@/lib/font-preview";
import { pickPreviewMold } from "@/lib/pick-preview-mold";

/**
 * Canvas tile for generic file uploads. Routes to the right preview mold
 * by file kind + mime type. Raster for images, Document for PDFs / other.
 */

export interface FileTileProps {
  file: ProjectFile;
  /** The WHOLE project's files. Required: see TileRouterProps (#2040). */
  assetFiles: readonly ProjectFile[];
  previewFit?: "cover" | "contain";
  className?: string;
}

export function FileTile({ file, assetFiles, previewFit = "cover", className }: FileTileProps) {
  if (isHtmlProjectFile(file) && file.storagePath) {
    return <HtmlFilePreview file={file} assetFiles={assetFiles} {...(className ? { className } : {})} />;
  }
  // Markdown uploads reuse the same iframe pipeline — GeneratedArtifactPreview
  // now detects `.md` content-types and renders via the escape-first
  // markdown helper (DesignMdEditor Preview tab parity).
  //
  // The markdown path returns before the asset resolver runs, so this list is
  // unused today. It is still passed: `isMarkdownProjectFile` (this branch) and
  // `isMarkdownArtifact` (the hook) are two predicates nothing keeps in sync,
  // and the day they diverge this branch reaches the resolver (#2040).
  if (isMarkdownProjectFile(file) && file.storagePath) {
    return <HtmlFilePreview file={file} assetFiles={assetFiles} {...(className ? { className } : {})} />;
  }
  if (isStoredFontFile(file)) {
    return <FontFilePreview file={file} compact {...(className ? { className } : {})} />;
  }
  const mold = pickPreviewMold(file);
  if (mold === "raster" && file.storagePath) {
    if (isSvgProjectFile(file)) {
      return <SvgRasterPreview file={file} fit={previewFit} {...(className ? { className } : {})} />;
    }
    return (
      <Raster
        src={buildDownloadUrl(file.id)}
        alt={file.name}
        filename={file.name}
        fit={previewFit}
        {...(className ? { className } : {})}
      />
    );
  }
  return <Document name={file.name} {...(className ? { className } : {})} />;
}
