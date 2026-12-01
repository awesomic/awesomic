import { Plus } from "lucide-react";
import { type MouseEvent, useRef, useState } from "react";
import { toast } from "sonner";
// Relative imports (not the @/ alias) — bun test flakes resolving the barrel
// alias in the full-suite cascade (AGENTS.md § Conditional gotchas).
import type { VideoCommentStatus } from "../../../api/video-comments";
import { useAuthStore } from "../../../stores/auth-store";
import { useCommentRevision, useVideoStudioStore } from "../../../stores/video-studio-store";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";
import { formatTimecode } from "../video-player-utils";
import { VideoCommentPopover } from "./VideoCommentPopover";
import { canModifyVideoComment } from "./video-comment-permissions";

const STATUS_STYLES: Record<VideoCommentStatus, string> = {
  open: "bg-foreground border-foreground text-white",
  in_progress: "bg-warning border-warning text-app-bg",
  resolved: "bg-elevated border-border-strong text-muted-foreground opacity-50",
};

// A pin shows while the playhead is within this many seconds of its timecode.
const TIMECODE_TOLERANCE_S = 0.5;

/** Normalized frame coordinate (0..1) → a clamped 0–100 CSS percentage. */
export function framePercent(normalized: number): number {
  if (!Number.isFinite(normalized)) return 0;
  return Math.min(100, Math.max(0, normalized * 100));
}

interface NewComment {
  frameX: number;
  frameY: number;
  timecode: number;
}

export interface VideoCommentLayerProps {
  assetId: string;
  currentTimecode: number;
  /** When true, clicking the frame drops a new comment at that pixel. */
  commentMode: boolean;
  onSeek: (seconds: number) => void;
  /** Select a clip in the preview by asset id — used to show an accepted revision in place. */
  onSelectClip?: ((clipId: string) => void) | undefined;
  className?: string;
}

export function VideoCommentLayer({
  assetId,
  currentTimecode,
  commentMode,
  onSeek,
  onSelectClip,
  className,
}: VideoCommentLayerProps) {
  const comments = useVideoStudioStore((s) => s.comments);
  const createComment = useVideoStudioStore((s) => s.createComment);
  const updateComment = useVideoStudioStore((s) => s.updateComment);
  const deleteComment = useVideoStudioStore((s) => s.deleteComment);
  const reviseScene = useVideoStudioStore((s) => s.reviseScene);
  const acceptRevision = useVideoStudioStore((s) => s.acceptRevision);
  const dismissRevision = useVideoStudioStore((s) => s.dismissRevision);
  const revisionReadyByComment = useVideoStudioStore((s) => s.revisionReadyByComment);
  const selectedId = useVideoStudioStore((s) => s.selectedCommentId);
  const selectComment = useVideoStudioStore((s) => s.selectComment);
  const currentUser = useAuthStore((s) => s.user);
  const [newComment, setNewComment] = useState<NewComment | null>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const existingAnchorRef = useRef<HTMLDivElement>(null);
  const newAnchorRef = useRef<HTMLDivElement>(null);

  const assetComments = comments.filter((c) => c.videoAssetId === assetId);
  const selected = selectedId ? (assetComments.find((c) => c.id === selectedId) ?? null) : null;
  const selectedRevision = useCommentRevision(selectedId);
  const visible = assetComments.filter(
    (c) => c.id === selectedId || Math.abs(c.timecodeSeconds - currentTimecode) <= TIMECODE_TOLERANCE_S,
  );

  const closePopovers = () => {
    selectComment(null);
    setNewComment(null);
  };

  const handleFrameClick = (e: MouseEvent<HTMLDivElement>) => {
    if (!commentMode) return;
    const rect = layerRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    selectComment(null);
    setNewComment({
      frameX: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
      frameY: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
      timecode: currentTimecode,
    });
  };

  const handleCreate = async (text: string) => {
    if (!newComment) return;
    try {
      await createComment({
        videoAssetId: assetId,
        frameX: newComment.frameX,
        frameY: newComment.frameY,
        timecodeSeconds: newComment.timecode,
        text,
      });
      setNewComment(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to add comment");
    }
  };

  const handleUpdate = async (commentId: string, patch: { text?: string; status?: VideoCommentStatus }) => {
    try {
      await updateComment(commentId, patch);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update comment");
    }
  };

  const handleDelete = async (commentId: string) => {
    try {
      await deleteComment(commentId);
      closePopovers();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to delete comment");
    }
  };

  const handleRevise = async (commentId: string, revisionPrompt: string) => {
    try {
      await reviseScene(commentId, revisionPrompt);
      toast.success("Revision started — the scene is regenerating.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't revise this scene.");
    }
  };

  const handleAcceptRevision = async (commentId: string) => {
    const newAssetId = revisionReadyByComment[commentId]?.newAssetId ?? null;
    try {
      await acceptRevision(commentId);
      if (newAssetId) onSelectClip?.(newAssetId);
      toast.success("Revised clip swapped in — re-export to refresh the final video.");
      closePopovers();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't use the revised clip.");
    }
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: pixel-precise frame commenting is inherently pointer-based; keyboard users add comments via the timeline list (follow-up).
    // biome-ignore lint/a11y/useKeyWithClickEvents: no keyboard analog for clicking an arbitrary frame pixel; keyboard path is the timeline list (follow-up).
    <div
      ref={layerRef}
      onClick={handleFrameClick}
      className={`absolute inset-0 ${commentMode ? "pointer-events-auto cursor-crosshair" : "pointer-events-none"} ${className ?? ""}`}
    >
      {visible.map((comment) => {
        const isSelected = comment.id === selectedId;
        const revisionReady = revisionReadyByComment[comment.id]?.status === "ready";
        return (
          <Tooltip key={comment.id}>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onSeek(comment.timecodeSeconds);
                  setNewComment(null);
                  selectComment(comment.id === selectedId ? null : comment.id);
                }}
                className={`pointer-events-auto absolute h-5 w-5 -translate-x-1/2 -translate-y-1/2 cursor-pointer rounded-full border-2 transition-all duration-150 hover:scale-125 ${STATUS_STYLES[comment.status]} ${
                  isSelected ? "z-10 scale-125 opacity-100 ring-2 ring-ring/50" : "z-[5]"
                } ${revisionReady ? "ring-2 ring-success" : ""}`}
                style={{ left: `${framePercent(comment.frameX)}%`, top: `${framePercent(comment.frameY)}%` }}
                aria-label={`Comment at ${formatTimecode(comment.timecodeSeconds)}${revisionReady ? " — revised clip ready" : ""}`}
              />
            </TooltipTrigger>
            <TooltipContent>
              {formatTimecode(comment.timecodeSeconds)} ({comment.status}){revisionReady ? " · revised clip ready" : ""}
            </TooltipContent>
          </Tooltip>
        );
      })}

      {selected && (
        <>
          <div
            ref={existingAnchorRef}
            aria-hidden="true"
            className="absolute h-0 w-0"
            style={{ left: `${framePercent(selected.frameX)}%`, top: `${framePercent(selected.frameY)}%` }}
          />
          <VideoCommentPopover
            mode="existing"
            comment={selected}
            anchorRef={existingAnchorRef}
            onUpdate={
              canModifyVideoComment(selected, currentUser)
                ? (text) => void handleUpdate(selected.id, { text })
                : undefined
            }
            onChangeStatus={(status) => void handleUpdate(selected.id, { status })}
            onDelete={canModifyVideoComment(selected, currentUser) ? () => void handleDelete(selected.id) : undefined}
            revisionPrompt={selected.text}
            onSubmitRevision={(text) => void handleRevise(selected.id, text)}
            revision={selectedRevision ? { status: selectedRevision.status } : undefined}
            onAcceptRevision={() => void handleAcceptRevision(selected.id)}
            onDismissRevision={() => dismissRevision(selected.id)}
            onClose={closePopovers}
          />
        </>
      )}

      {newComment && !selected && (
        <>
          <div
            ref={newAnchorRef}
            aria-hidden="true"
            className="absolute h-0 w-0"
            style={{ left: `${framePercent(newComment.frameX)}%`, top: `${framePercent(newComment.frameY)}%` }}
          />
          {/* Placeholder pin at the clicked pixel while composing. */}
          <span
            className="pointer-events-none absolute z-10 grid h-5 w-5 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border-2 border-dashed border-foreground bg-app-bg text-muted-foreground"
            style={{ left: `${framePercent(newComment.frameX)}%`, top: `${framePercent(newComment.frameY)}%` }}
            aria-hidden="true"
          >
            <Plus className="h-3 w-3" />
          </span>
          <VideoCommentPopover
            mode="new"
            anchorRef={newAnchorRef}
            timecodeSeconds={newComment.timecode}
            onSubmit={(text) => void handleCreate(text)}
            onClose={closePopovers}
          />
        </>
      )}
    </div>
  );
}
