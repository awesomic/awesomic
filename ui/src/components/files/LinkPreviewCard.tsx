import type { ProjectFile } from "@/api/files";
import { Reference } from "@/components/files/preview-molds/Reference";
import { Skeleton } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { extractDomain, guessFaviconUrl } from "@/lib/url-metadata";

/**
 * Specialisation of the Reference preview mold for link files (FINAL-PLAN
 * §4.2.3). Reads OG metadata out of `file.metadata.og` and renders the
 * card. While OG is still being fetched (og key absent), a skeleton holds
 * the layout.
 *
 * A missing og.image is fine — Reference renders title + favicon + domain
 * without the preview image. Missing favicon falls back to a generic glyph
 * inside Reference.
 */

export interface LinkPreviewCardProps {
  file: ProjectFile;
  className?: string;
}

interface OgMetadata {
  title?: string;
  image?: string;
  favicon?: string;
  description?: string;
}

function readOg(file: ProjectFile): OgMetadata | null {
  const raw = (file.metadata as Record<string, unknown> | null)?.og;
  if (!raw || typeof raw !== "object") return null;
  return raw as OgMetadata;
}

export function LinkPreviewCard({ file, className }: LinkPreviewCardProps) {
  const url = file.externalUrl;
  if (!url) return null;
  const og = readOg(file);
  // og key absent on the row → backend OG fetch hasn't landed yet. Hold
  // the aspect with a skeleton so the tile doesn't jump in/out of layout.
  if (!og) {
    return (
      <div className={cn("aspect-video overflow-hidden rounded-md border border-border", className)} aria-busy="true">
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }
  return (
    <Reference
      url={url}
      title={og.title ?? file.name}
      domain={extractDomain(url)}
      faviconUrl={og.favicon ?? guessFaviconUrl(url)}
      ogImageUrl={og.image ?? null}
      {...(className ? { className } : {})}
    />
  );
}
