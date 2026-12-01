import type { ReactNode } from "react";
import { Badge } from "@/components/ui";

export interface VideoStudioTitleRowProps {
  /** The title element itself — a heading, or an inline-rename control. */
  title: ReactNode;
  platform?: string | undefined;
  durationSeconds?: number | undefined;
  /** Extra badges that read as part of the pair, e.g. the export-flow status. */
  status?: ReactNode;
  /** Rendered before the title, e.g. a Back button. */
  leading?: ReactNode;
}

function videoStudioFormatLabel(platform?: string, durationSeconds?: number): string | null {
  const parts: string[] = [];
  if (platform) parts.push(platform.replace(/_/g, " "));
  if (durationSeconds != null) parts.push(`${durationSeconds}s`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * The one-row project identity every Video Studio surface shows: title, then the
 * format/duration pill, then whatever status the surface adds. The standalone
 * editor header renders it today.
 *
 * `basis-72` is the floor the group refuses to shrink past, so a wrapping header
 * breaks onto a second line instead of squeezing the title to zero width.
 */
export function VideoStudioTitleRow({ title, platform, durationSeconds, status, leading }: VideoStudioTitleRowProps) {
  const formatLabel = videoStudioFormatLabel(platform, durationSeconds);
  return (
    <div className="flex min-w-0 flex-1 basis-72 items-center gap-2">
      {leading}
      <div className="flex min-w-0 items-center">{title}</div>
      {formatLabel ? (
        <Badge variant="outline" className="shrink-0">
          {formatLabel}
        </Badge>
      ) : null}
      {status}
    </div>
  );
}
