import type { CSSProperties, ReactNode } from "react";
import type { ProjectFile } from "@/api/files";
import { FontFaceStyle, fontPreviewFamily } from "@/components/files/FontFilePreview";
import {
  DesignMdIcon,
  FigmaIcon,
  FileDocIcon,
  FileFontIcon,
  FileGenericIcon,
  FileImageIcon,
  FilePdfIcon,
  FileVideoIcon,
  LinkGenericIcon,
  SparklesIcon,
} from "@/components/icons";
import { cn } from "@/components/ui/cn";
import { getFontPreviewMeta, isFontFile, isStoredFontFile } from "@/lib/font-preview";
import { extractDomain } from "@/lib/url-metadata";
import { PurposeTagChip } from "./PurposeTagChip";

/**
 * Compact row for the project list drawer and folder listings. One file per
 * line: kind icon, name (truncated), purpose chip, optional domain suffix
 * for links. Row click opens the inspector. No hover-only info — the drawer
 * is narrow and every glance has to identify the file.
 */

export interface FileRowProps {
  file: ProjectFile;
  selected?: boolean;
  onClick?: (file: ProjectFile) => void;
  onPurposeClick?: (file: ProjectFile) => void;
  showPurpose?: boolean;
  endAdornment?: ReactNode;
  compact?: boolean;
  className?: string;
}

function pickIcon(file: ProjectFile) {
  if (file.kind === "generated_artifact") return SparklesIcon;
  if (file.kind === "link") {
    const source = (file.metadata as { source?: unknown } | null)?.source;
    if (source === "figma") return FigmaIcon;
    return LinkGenericIcon;
  }
  if (file.kind === "design_md") return DesignMdIcon;
  if (file.kind === "video") return FileVideoIcon;
  const mime = (file.mimeType ?? "").toLowerCase();
  if (isFontFile(file)) return FileFontIcon;
  if (mime.startsWith("image/")) return FileImageIcon;
  if (mime === "application/pdf") return FilePdfIcon;
  if (mime === "application/msword" || mime.includes("wordprocessingml")) return FileDocIcon;
  return FileGenericIcon;
}

export function FileRow({
  file,
  selected = false,
  onClick,
  onPurposeClick,
  showPurpose = true,
  endAdornment,
  compact = false,
  className,
}: FileRowProps) {
  const Icon = pickIcon(file);
  const domainSuffix = file.kind === "link" && file.externalUrl ? extractDomain(file.externalUrl) : null;
  const fontMeta = isStoredFontFile(file) ? getFontPreviewMeta(file.name) : null;
  const fontFamily = fontMeta ? fontPreviewFamily(file.id) : null;
  const fontNameStyle: CSSProperties | undefined =
    fontMeta && fontFamily
      ? { fontFamily: `"${fontFamily}", var(--font-heading)`, fontWeight: fontMeta.weight, fontStyle: fontMeta.style }
      : undefined;
  const handleRowClick = () => onClick?.(file);
  const handlePurposeClick = onPurposeClick ? () => onPurposeClick(file) : undefined;

  return (
    <>
      {fontMeta && <FontFaceStyle file={file} />}
      <button
        type="button"
        onClick={handleRowClick}
        data-list-row="true"
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleRowClick();
          }
        }}
        className={cn(
          "flex w-full items-center rounded-sm text-left transition-colors duration-100",
          compact ? "gap-1.5 px-1 py-0 text-xs" : "gap-2 px-2 py-1.5 text-sm",
          "cursor-pointer text-muted-foreground hover:bg-muted/50 hover:text-foreground",
          selected && "bg-muted text-foreground",
          className,
        )}
      >
        <span className={cn("shrink-0 text-muted-foreground", file.kind === "generated_artifact" && "text-foreground")}>
          <Icon />
        </span>
        <span className="min-w-0 flex-1 truncate">
          <span style={fontNameStyle}>{file.name}</span>
          {domainSuffix && (
            <span className="ml-1.5 font-mono text-xs tabular-nums text-muted-foreground">· {domainSuffix}</span>
          )}
        </span>
        {endAdornment}
        {showPurpose && (
          <PurposeTagChip purpose={file.purpose} {...(handlePurposeClick ? { onClick: handlePurposeClick } : {})} />
        )}
      </button>
    </>
  );
}
