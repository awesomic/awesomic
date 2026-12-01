import { ChatBubbleIcon, XMarkIcon } from "@/components/icons";
import { useCommentStore } from "@/stores/comment-store";

export interface CommentChipsRowProps {
  /** Task whose staged comments should render as chips. */
  taskId: string;
  /**
   * Locate a comment from a chip click. When provided (the split chat page), it
   * opens the preview pane if closed and anchors to the pin; otherwise the chip
   * just focuses the comment in the shared store.
   */
  onLocate?: (commentId: string) => void;
}

/**
 * Renders the comments tagged into the composer via "Solve with AI" as
 * removable chips above the input. Mirrors the skill chip styling. Renders
 * nothing when nothing is staged, so other composers reserve no dead space.
 *
 * Clicking a chip stays in the chat and just focuses the comment: the preview
 * scrolls to where it was left and shows its numbered pin. Clicking that pin on
 * the preview is what opens comment mode (see CommentOverlay).
 */
export function CommentChipsRow({ taskId, onLocate }: CommentChipsRowProps) {
  const stagedIds = useCommentStore((s) => s.staged[taskId]);
  const comments = useCommentStore((s) => s.comments[taskId]);
  const unstageComment = useCommentStore((s) => s.unstageComment);
  const focusComment = useCommentStore((s) => s.focusComment);
  const locate = onLocate ?? focusComment;

  if (!stagedIds || stagedIds.length === 0) return null;

  // Resolve each staged id to its comment; drop any that no longer exist.
  const chips = stagedIds
    .map((id) => comments?.find((c) => c.id === id))
    .filter((c): c is NonNullable<typeof c> => c != null);
  if (chips.length === 0) return null;

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {chips.map((comment) => (
        <span
          key={comment.id}
          className="inline-flex h-7 max-w-full items-center overflow-hidden rounded-md border border-border bg-muted text-sm text-foreground"
        >
          <button
            type="button"
            onClick={() => locate(comment.id)}
            className="inline-flex h-full min-w-0 items-center gap-1.5 px-2 text-left hover:bg-accent hover:text-accent-foreground focus:outline-none focus-visible:bg-accent focus-visible:text-accent-foreground"
            aria-label={`Show this comment on the preview: ${comment.text}`}
          >
            <ChatBubbleIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">{comment.text}</span>
          </button>
          <button
            type="button"
            onClick={() => unstageComment(taskId, comment.id)}
            className="inline-flex h-full w-6 shrink-0 items-center justify-center border-l border-border text-muted-foreground hover:bg-background hover:text-foreground focus:outline-none focus-visible:bg-background focus-visible:text-foreground"
            aria-label="Remove comment from message"
          >
            <XMarkIcon className="size-3" />
          </button>
        </span>
      ))}
    </div>
  );
}
