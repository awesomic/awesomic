import { type ReactElement, useEffect, useRef, useState } from "react";
import { buildDownloadUrl, buildStreamUrl, type ProjectFile } from "@/api/files";
import { GeneratedArtifactPreview } from "@/components/files/GeneratedArtifactPreview";
import {
  DesignMdIcon,
  FileDocIcon,
  FileFontIcon,
  FileGenericIcon,
  FileImageIcon,
  FilePdfIcon,
  FileVideoIcon,
  LinkGenericIcon,
  SparklesIcon,
} from "@/components/icons";
import { Skeleton } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { isHtmlProjectFile, isImageProjectFile, isSvgProjectFile } from "@/lib/canvas-layout";
import { isPdfProjectFile } from "@/lib/file-text-preview";
import { isFontFile } from "@/lib/font-preview";

interface ProjectFileThumbnailProps {
  file: ProjectFile;
  className?: string | undefined;
  /** The project's files, so an HTML thumbnail can resolve its own asset refs.
   *  Without them every private ref resolves to null, and one null ref throws —
   *  the tile renders an error card instead of the page (issue #2001). Must be
   *  the whole project list, not the current folder level: a page in a folder
   *  legitimately references `../images/logo.png`. Required, not optional: an
   *  omitted list is the exact shape that shipped #2001 (#2040). */
  assetFiles: readonly ProjectFile[];
}

export function ProjectFileThumbnail({ file, className, assetFiles }: ProjectFileThumbnailProps): ReactElement {
  if (file.storagePath && isImageProjectFile(file)) {
    return <LazyImageThumbnail key={file.id} file={file} className={className} />;
  }

  if (file.storagePath && (file.kind === "generated_artifact" || isHtmlProjectFile(file))) {
    return <ArtifactThumbnail file={file} className={className} assetFiles={assetFiles} />;
  }

  return (
    <span
      className={cn(thumbnailClassName(className), "flex items-center justify-center bg-muted text-muted-foreground")}
    >
      <ProjectFileThumbnailIcon file={file} />
    </span>
  );
}

// Images carry no asset refs of their own, so this branch deliberately does
// NOT take `assetFiles` (#2040).
function LazyImageThumbnail({ file, className }: { file: ProjectFile; className?: string | undefined }): ReactElement {
  const [loaded, setLoaded] = useState(false);
  const src = isSvgProjectFile(file) ? buildDownloadUrl(file.id) : buildStreamUrl(file.id);

  return (
    <span className={thumbnailClassName(className)}>
      {!loaded && <Skeleton className="absolute inset-0 rounded-none" />}
      <img
        src={src}
        alt=""
        aria-hidden="true"
        loading="lazy"
        draggable={false}
        onLoad={() => setLoaded(true)}
        onError={() => setLoaded(true)}
        className={cn("block size-full object-cover transition-opacity", loaded ? "opacity-100" : "opacity-0")}
      />
    </span>
  );
}

// Renders a REAL visual preview of the page (the same inlined-srcDoc render the
// modal uses) instead of the raw served bytes, so HTML / generated artifacts
// show as a tiny rendered thumbnail rather than a wall of code (§27 review).
// Lazy: the heavy preview only mounts once the cell scrolls near the viewport.
function ArtifactThumbnail({
  file,
  className,
  assetFiles,
}: {
  file: ProjectFile;
  className?: string | undefined;
  assetFiles: readonly ProjectFile[];
}): ReactElement {
  const frameRef = useRef<HTMLSpanElement | null>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (visible) return;
    const node = frameRef.current;
    if (!node) return;
    if (!("IntersectionObserver" in window)) {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        setVisible(true);
        observer.disconnect();
      },
      { rootMargin: "640px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [visible]);

  return (
    <span ref={frameRef} className={cn(thumbnailClassName(className), "bg-white")}>
      {visible ? (
        <GeneratedArtifactPreview
          file={file}
          assetFiles={assetFiles}
          desktopViewport
          fitMode="fill"
          interactive={false}
          showImageChrome={false}
          className="pointer-events-none size-full rounded-none border-0"
        />
      ) : (
        <Skeleton className="size-full rounded-none" />
      )}
    </span>
  );
}

export function ProjectFileThumbnailIcon({
  file,
  className,
}: {
  file: ProjectFile;
  className?: string | undefined;
}): ReactElement {
  const Icon = pickThumbnailIcon(file);
  return <Icon className={cn("size-5", className)} />;
}

function pickThumbnailIcon(file: ProjectFile) {
  if (file.kind === "generated_artifact") return SparklesIcon;
  if (file.kind === "link") return LinkGenericIcon;
  if (file.kind === "design_md") return DesignMdIcon;
  if (file.kind === "video") return FileVideoIcon;
  if (isFontFile(file)) return FileFontIcon;
  if (isPdfProjectFile(file)) return FilePdfIcon;
  const mime = (file.mimeType ?? "").toLowerCase();
  if (mime.startsWith("image/")) return FileImageIcon;
  if (mime === "application/msword" || mime.includes("wordprocessingml")) return FileDocIcon;
  return FileGenericIcon;
}

function thumbnailClassName(className?: string): string {
  return cn("relative h-14 w-24 shrink-0 overflow-hidden rounded-md border border-border/80 bg-background", className);
}
