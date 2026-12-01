import { type ReactElement, useEffect } from "react";
import { ChatBubbleIcon } from "@/components/icons";
import { commentVisibleOnVersion } from "@/components/task/session-version-picker-helpers";
import { Toggle } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { useAuthStore } from "@/stores/auth-store";
import { hasUnseenComments, useCommentSeenStore } from "@/stores/comment-seen-store";
import { useCommentStore } from "@/stores/comment-store";

const EMPTY: never[] = [];

interface PreviewCommentToggleProps {
  /** Comment thread id (task id) — drives the open-comment count. */
  threadId: string;
  /** Generation being viewed — the badge counts only its open comments. */
  artifactVersion: number;
  /**
   * Container-query class that hides the "Comments" label when the split
   * toolbar gets too narrow, leaving an icon-only toggle. Caller-controlled
   * because the breakpoint depends on what else shares the row. Omitted in
   * fullscreen, where the label always shows.
   */
  labelHideClassName?: string;
  /** Disabled while a historical version is pinned (comments apply to the latest). */
  disabled?: boolean;
}

/**
 * Comment-mode control (HTML previews only) — a Mira Toggle sized to match the
 * sibling toolbar toggles (viewport switch). Off: icon + "Comments". On: the
 * toggle's pressed state. The count of still-open comments (left but not yet
 * sent to chat or resolved) rides inline in the label as "Comments (N)". A red
 * dot on the icon flags comments a teammate left that the user hasn't opened yet.
 */
export function PreviewCommentToggle({
  threadId,
  artifactVersion,
  labelHideClassName,
  disabled = false,
}: PreviewCommentToggleProps): ReactElement {
  const isCommentMode = useCommentStore((s) => s.commentModeTaskId === threadId);
  const setCommentMode = useCommentStore((s) => s.setCommentMode);
  const comments = useCommentStore((s) => s.comments[threadId] ?? EMPTY);
  const currentUser = useAuthStore((s) => s.user);
  const seenIso = useCommentSeenStore((s) => s.seenAt[threadId]);
  const markSeen = useCommentSeenStore((s) => s.markSeen);

  const openCount = (() => {
    let count = 0;
    for (const comment of comments) {
      if (
        comment.parentCommentId == null &&
        comment.status === "open" &&
        commentVisibleOnVersion(comment, artifactVersion)
      ) {
        count += 1;
      }
    }
    return count;
  })();

  const hasUnseen = hasUnseenComments(comments, currentUser?.id ?? null, currentUser?.name ?? null, seenIso);

  // Opening comment mode (via this toggle, a pin, or a chat notice) means the
  // user is now looking at the comments — acknowledge them so the dot clears.
  useEffect(() => {
    if (isCommentMode) markSeen(threadId);
  }, [isCommentMode, threadId, markSeen]);

  return (
    <Toggle
      variant="outline"
      size="sm"
      pressed={isCommentMode}
      disabled={disabled}
      onPressedChange={(on) => setCommentMode(on, threadId)}
      aria-label={isCommentMode ? "Comments: on" : hasUnseen ? "Comments: off (unread)" : "Comments: off"}
      className="h-7! gap-1.5 px-2 font-normal! text-muted-foreground data-[state=on]:bg-muted! data-[state=on]:text-foreground!"
    >
      <span className="relative shrink-0">
        <ChatBubbleIcon className="size-3.5" />
        {!isCommentMode && hasUnseen && (
          <span
            aria-hidden="true"
            className="-top-0.5 -left-0.5 absolute size-1.5 rounded-full bg-destructive ring-2 ring-background"
          />
        )}
      </span>
      <span className={cn("text-xs font-normal!", labelHideClassName)}>
        {isCommentMode ? "Comments: on" : `Comments: off${openCount > 0 ? ` (${openCount})` : ""}`}
      </span>
    </Toggle>
  );
}
