import type { MouseEvent } from "react";
import type { VideoCommentStatus } from "../../../api/video-comments";
import { useVideoStudioStore } from "../../../stores/video-studio-store";
import { cn } from "../../ui/cn";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";
import { formatTimecode } from "../video-player-utils";

const DOT_COLOR: Record<VideoCommentStatus, string> = {
  open: "bg-foreground",
  in_progress: "bg-warning",
  resolved: "bg-text-muted",
};

const STATUS_LABEL: Record<VideoCommentStatus, string> = {
  open: "Open",
  in_progress: "In progress",
  resolved: "Resolved",
};

export interface VideoCommentTimelineProps {
  assetId: string;
  duration: number;
  onSeek: (seconds: number) => void;
  className?: string;
}

/**
 * Comment markers on the scrubber track. Each dot sits at its timecode; hovering
 * previews the comment text, and clicking jumps the playhead there AND opens the
 * comment's popover on the frame — both surfaces share `selectedCommentId` in
 * the store, so the timeline and the frame overlay agree on what's "open".
 */
export function VideoCommentTimeline({ assetId, duration, onSeek, className }: VideoCommentTimelineProps) {
  const comments = useVideoStudioStore((s) => s.comments);
  const selectComment = useVideoStudioStore((s) => s.selectComment);

  if (duration <= 0) return null;
  const markers = comments.filter((c) => c.videoAssetId === assetId && c.timecodeSeconds <= duration + 0.001);
  if (markers.length === 0) return null;

  const open = (e: MouseEvent, commentId: string, timecode: number) => {
    e.stopPropagation();
    onSeek(timecode);
    selectComment(commentId);
  };

  return (
    <div className={cn("pointer-events-none absolute inset-0", className)}>
      {markers.map((c) => (
        <Tooltip key={c.id}>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={(e) => open(e, c.id, c.timecodeSeconds)}
              onPointerDown={(e) => e.stopPropagation()}
              aria-label={`Comment at ${formatTimecode(c.timecodeSeconds)} — ${STATUS_LABEL[c.status]}`}
              style={{ left: `${(c.timecodeSeconds / duration) * 100}%` }}
              className={cn(
                "pointer-events-auto absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 cursor-pointer rounded-full border border-white shadow-sm transition-transform hover:scale-150 focus-visible:scale-150 focus-visible:outline-none",
                DOT_COLOR[c.status],
                c.status === "resolved" && "opacity-50",
              )}
            />
          </TooltipTrigger>
          <TooltipContent side="top" className="max-w-56">
            <p className="line-clamp-3 text-xs leading-snug">{c.text}</p>
            <p className="mt-0.5 text-[10px] text-muted-foreground">
              {c.authorName ? `${c.authorName} · ` : ""}
              {formatTimecode(c.timecodeSeconds)} · {STATUS_LABEL[c.status]}
            </p>
          </TooltipContent>
        </Tooltip>
      ))}
    </div>
  );
}
