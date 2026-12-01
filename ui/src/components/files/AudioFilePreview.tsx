import { Download, Music } from "lucide-react";
import { isAudioMimeType } from "../../lib/audio-preview";
import { cn } from "../ui/cn";

export interface AudioFilePreviewProps {
  src: string;
  title: string;
  mimeType?: string | null;
  downloadUrl?: string | null;
  showChrome?: boolean;
  className?: string;
}

/** Streams an audio file into the browser's player; the bytes are never loaded into memory up front. */
export function AudioFilePreview({
  src,
  title,
  mimeType,
  downloadUrl,
  showChrome = true,
  className,
}: AudioFilePreviewProps) {
  const sourceType = isAudioMimeType(mimeType) ? mimeType?.split(";")[0]?.trim() : undefined;

  return (
    <figure className={cn("flex min-h-48 flex-col overflow-hidden rounded-md border border-border bg-card", className)}>
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 p-6">
        <Music className="size-10 text-muted-foreground" aria-hidden="true" />
        {/* biome-ignore lint/a11y/useMediaCaption: generated and uploaded audio does not include caption tracks */}
        <audio
          controls
          preload="metadata"
          className="w-full max-w-md"
          aria-label={`Play ${title}`}
          title={title}
          crossOrigin="use-credentials"
        >
          <source src={src} {...(sourceType ? { type: sourceType } : {})} />
          Your browser does not support audio playback.
        </audio>
      </div>
      {showChrome && (
        <figcaption className="flex min-h-10 items-center justify-between gap-3 border-t border-border bg-card px-3 py-2 text-foreground">
          <span className="min-w-0 truncate font-mono text-xs">{title}</span>
          {downloadUrl ? (
            <a
              href={downloadUrl}
              download={title.split("/").pop() ?? title}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
            >
              <Download className="size-3.5" />
              Download
            </a>
          ) : null}
        </figcaption>
      )}
    </figure>
  );
}
