interface Measurable {
  getBoundingClientRect(): DOMRect;
}

import { Loader2 } from "lucide-react";
import { type RefObject, useEffect, useRef, useState } from "react";
import type { VideoComment, VideoCommentStatus } from "../../../api/video-comments";
import { Popover, PopoverAnchor, PopoverContent } from "../../ui/popover";
import { formatTimecode } from "../video-player-utils";

const STATUS_BADGE: Record<VideoCommentStatus, { label: string; className: string }> = {
  open: { label: "Open", className: "bg-foreground/20 text-foreground" },
  in_progress: { label: "In Progress", className: "bg-warning/20 text-warning" },
  resolved: { label: "Resolved", className: "bg-text-muted/20 text-text-muted" },
};

interface NewVideoCommentPopoverProps {
  mode: "new";
  anchorRef: RefObject<HTMLDivElement | null>;
  timecodeSeconds: number;
  onSubmit: (text: string) => void;
  onClose: () => void;
}

interface ExistingVideoCommentPopoverProps {
  mode: "existing";
  comment: VideoComment;
  anchorRef: RefObject<HTMLDivElement | null>;
  /** Absent when the viewer may not rewrite this comment (not its author or an admin). */
  onUpdate?: ((text: string) => void) | undefined;
  onChangeStatus: (status: VideoCommentStatus) => void;
  /** Absent when the viewer may not delete this comment. */
  onDelete?: (() => void) | undefined;
  onClose: () => void;
  onSubmitRevision?: (text: string) => void;
  revisionPrompt?: string;
  revision?: { status: "generating" | "ready" } | undefined;
  onAcceptRevision?: () => void;
  onDismissRevision?: () => void;
}

type VideoCommentPopoverProps = NewVideoCommentPopoverProps | ExistingVideoCommentPopoverProps;

export function VideoCommentPopover(props: VideoCommentPopoverProps) {
  const { anchorRef, onClose } = props;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const initialText = props.mode === "existing" ? props.comment.text : "";
  const [text, setText] = useState(initialText);
  const [isEditing, setIsEditing] = useState(props.mode === "new");
  const [isRevisionEditing, setIsRevisionEditing] = useState(false);
  const [revisionText, setRevisionText] = useState(
    props.mode === "existing" ? (props.revisionPrompt ?? props.comment.text) : "",
  );

  useEffect(() => {
    if (isEditing || isRevisionEditing) textareaRef.current?.focus();
  }, [isEditing, isRevisionEditing]);

  const handleSubmit = () => {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (props.mode === "new") {
      props.onSubmit(trimmed);
    } else {
      props.onUpdate?.(trimmed);
      setIsEditing(false);
    }
  };

  const timecode = props.mode === "existing" ? props.comment.timecodeSeconds : props.timecodeSeconds;
  const handleSubmitRevision = () => {
    if (props.mode !== "existing") return;
    const trimmed = revisionText.trim();
    if (!trimmed) return;
    props.onSubmitRevision?.(trimmed);
    setIsRevisionEditing(false);
  };

  return (
    <Popover
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <PopoverAnchor virtualRef={anchorRef as RefObject<Measurable>} />
      <PopoverContent
        side="top"
        align="center"
        sideOffset={12}
        collisionPadding={12}
        avoidCollisions
        className="w-64 overflow-hidden rounded-xl border-0 p-0 shadow-2xl glass-strong"
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
      >
        {props.mode === "existing" && !isEditing && !isRevisionEditing && (
          <div className="space-y-2 p-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <span
                  className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${STATUS_BADGE[props.comment.status].className}`}
                >
                  {STATUS_BADGE[props.comment.status].label}
                </span>
                <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                  {formatTimecode(timecode)}
                </span>
              </div>
              <div className="flex items-center gap-1">
                {props.onUpdate && (
                  <button
                    type="button"
                    onClick={() => setIsEditing(true)}
                    className="cursor-pointer rounded px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-white/10 hover:text-foreground"
                  >
                    Edit
                  </button>
                )}
                {props.onDelete && (
                  <button
                    type="button"
                    onClick={props.onDelete}
                    className="cursor-pointer rounded px-1.5 py-0.5 text-[10px] text-error transition-colors hover:bg-white/10 hover:text-error/80"
                  >
                    Delete
                  </button>
                )}
              </div>
            </div>
            {props.comment.authorName && (
              <p className="text-[10px] font-medium text-muted-foreground">{props.comment.authorName}</p>
            )}
            <p className="text-xs leading-relaxed text-foreground">{props.comment.text}</p>
            <div className="space-y-1.5 border-t border-glass-border pt-1.5">
              <div className="flex flex-wrap items-center gap-1">
                {props.comment.status === "open" && (
                  <button
                    type="button"
                    onClick={() => props.onChangeStatus("in_progress")}
                    className="cursor-pointer rounded px-2 py-1 text-[10px] text-warning transition-colors hover:bg-white/10"
                  >
                    Mark In Progress
                  </button>
                )}
                {props.comment.status !== "resolved" ? (
                  <button
                    type="button"
                    onClick={() => props.onChangeStatus("resolved")}
                    className="cursor-pointer rounded px-2 py-1 text-[10px] text-success transition-colors hover:bg-white/10"
                  >
                    Resolve
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => props.onChangeStatus("open")}
                    className="cursor-pointer rounded px-2 py-1 text-[10px] text-muted-foreground transition-colors hover:bg-white/10 hover:text-foreground"
                  >
                    Reopen
                  </button>
                )}
              </div>
              <div className="flex items-center justify-end">
                {props.revision?.status === "ready" ? (
                  <div className="flex items-center gap-1">
                    {props.onDismissRevision && (
                      <button
                        type="button"
                        onClick={props.onDismissRevision}
                        className="cursor-pointer rounded px-2 py-1 text-[10px] text-muted-foreground transition-colors hover:bg-white/10 hover:text-foreground"
                      >
                        Discard
                      </button>
                    )}
                    {props.onAcceptRevision && (
                      <button
                        type="button"
                        onClick={props.onAcceptRevision}
                        className="cursor-pointer rounded bg-success px-2 py-1 text-[10px] font-medium text-white transition-colors hover:bg-success/80"
                      >
                        Use revised clip
                      </button>
                    )}
                  </div>
                ) : props.revision?.status === "generating" ? (
                  <button
                    type="button"
                    disabled
                    className="flex cursor-not-allowed items-center gap-1.5 rounded bg-foreground px-2.5 py-1 text-[10px] font-medium text-white opacity-70"
                  >
                    <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                    Revising…
                  </button>
                ) : (
                  props.onSubmitRevision && (
                    <button
                      type="button"
                      onClick={() => {
                        setRevisionText(props.revisionPrompt ?? props.comment.text);
                        setIsRevisionEditing(true);
                      }}
                      className="cursor-pointer rounded bg-foreground px-2.5 py-1 text-[10px] font-medium text-white transition-colors hover:bg-foreground/80"
                    >
                      Revise scene
                    </button>
                  )
                )}
              </div>
            </div>
          </div>
        )}

        {props.mode === "existing" && isRevisionEditing && (
          <div className="space-y-2 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                {formatTimecode(timecode)}
              </span>
              <span className="text-[10px] font-medium text-muted-foreground">Scene revision</span>
            </div>
            <textarea
              ref={textareaRef}
              value={revisionText}
              onChange={(e) => setRevisionText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) handleSubmitRevision();
              }}
              placeholder="Describe the scene revision..."
              className="h-20 w-full resize-none rounded border border-glass-border bg-white/5 p-2 text-xs text-foreground placeholder-text-muted focus:border-foreground focus:outline-none"
            />
            <div className="flex justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setIsRevisionEditing(false)}
                className="cursor-pointer rounded px-2.5 py-1 text-[10px] text-muted-foreground transition-colors hover:bg-white/10 hover:text-foreground"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSubmitRevision}
                disabled={!revisionText.trim()}
                className="cursor-pointer rounded bg-foreground px-2.5 py-1 text-[10px] font-medium text-white transition-colors hover:bg-foreground/80 disabled:cursor-not-allowed disabled:opacity-40"
              >
                Start revision
              </button>
            </div>
          </div>
        )}

        {(props.mode === "new" || isEditing) && (
          <div className="space-y-2 p-3">
            <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
              {formatTimecode(timecode)}
            </span>
            <textarea
              ref={textareaRef}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) handleSubmit();
              }}
              placeholder="Leave a comment..."
              className="h-16 w-full resize-none rounded border border-glass-border bg-white/5 p-2 text-xs text-foreground placeholder-text-muted focus:border-foreground focus:outline-none"
            />
            <div className="flex justify-end gap-1.5">
              <button
                type="button"
                onClick={onClose}
                className="cursor-pointer rounded px-2.5 py-1 text-[10px] text-muted-foreground transition-colors hover:bg-white/10 hover:text-foreground"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSubmit}
                disabled={!text.trim()}
                className="cursor-pointer rounded bg-foreground px-2.5 py-1 text-[10px] font-medium text-white transition-colors hover:bg-foreground/80 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {props.mode === "new" ? "Add" : "Save"}
              </button>
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
