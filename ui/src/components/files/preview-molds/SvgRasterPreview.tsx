import { buildDownloadUrl, type ProjectFile } from "@/api/files";
// Relative import: bun test's `@/` alias flakes for un-mocked modules (AGENTS.md § Conditional gotchas).
import { useSvgDataUrl } from "../../../hooks/use-svg-data-url";
import { Document } from "./Document";
import { Raster } from "./Raster";

export interface SvgRasterPreviewProps {
  file: ProjectFile;
  fit?: "cover" | "contain";
  className?: string;
}

export function SvgRasterPreview({ file, fit = "cover", className }: SvgRasterPreviewProps) {
  // Fetch the protected bytes and render them as a non-executing data: URL —
  // shared with the chat message thumbnail via useSvgDataUrl.
  const { src, failed } = useSvgDataUrl(buildDownloadUrl(file.id));

  if (failed || !src) return <Document name={file.name} {...(className ? { className } : {})} />;
  return <Raster src={src} alt={file.name} filename={file.name} fit={fit} {...(className ? { className } : {})} />;
}
