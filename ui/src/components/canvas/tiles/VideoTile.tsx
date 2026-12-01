import { buildStreamUrl, type ProjectFile } from "@/api/files";
import { cn } from "@/components/ui/cn";

/**
 * Canvas tile for uploaded videos. Uses an HTML5 `<video>` with the
 * poster attr populated by `metadata.poster` when present; otherwise
 * the first frame is fetched on mount. Inline playback is native —
 * range requests are served by the backend stream endpoint.
 */

export interface VideoTileProps {
  file: ProjectFile;
  className?: string;
}

export function VideoTile({ file, className }: VideoTileProps) {
  const metadata = file.metadata as { poster?: string } | null;
  const poster = metadata?.poster ?? undefined;
  const src = buildStreamUrl(file.id);
  return (
    <figure
      className={cn(
        "group relative overflow-hidden rounded-md border border-border bg-card transition-shadow duration-150 hover:shadow-hover",
        className,
      )}
    >
      {/* biome-ignore lint/a11y/useMediaCaption: user-uploaded video, no caption track available — caption-generation is Sprint 4+ scope */}
      <video src={src} poster={poster} controls preload="metadata" className="block h-full w-full object-cover" />
      <span className="pointer-events-none absolute inset-0 bg-foreground/[0.05]" aria-hidden="true" />
    </figure>
  );
}
