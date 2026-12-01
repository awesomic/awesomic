import { ArrowRight } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { Comment } from "@/api/types";
import { MoreHorizontalIcon } from "@/components/icons";
import {
  Avatar,
  AvatarFallback,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  Textarea,
} from "@/components/ui";
import { formatLocalClock } from "@/lib/local-time";

// Match the chat composer's Send button: compact height, normal weight.
export const ACTION_BUTTON = "h-7 min-h-7 font-normal!";

export function initials(name: string | null | undefined): string {
  const words = (name ?? "")
    .replace(/@.*$/, "")
    .split(/\s+/)
    .map((w) => w.trim())
    .filter(Boolean);
  if (words.length === 0) return "?";
  return words
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? "")
    .join("");
}

/** Avatar + name + time row, shared by the popover thread and the panel. The
    `children` slot holds right-aligned controls (⋮ menu, select checkbox). */
export function CommentIdentity({
  author,
  detached,
  createdAt,
  children,
}: {
  author: string | null;
  detached?: boolean;
  createdAt: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-2 text-studio-chat-meta text-text-muted">
      {!detached && (
        <Avatar size="sm">
          <AvatarFallback>{initials(author)}</AvatarFallback>
        </Avatar>
      )}
      <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
        <span className="truncate font-medium text-muted-foreground">
          {detached ? "Former teammate" : (author ?? "Someone")}
        </span>
        <span className="shrink-0">{formatLocalClock(createdAt)}</span>
      </div>
      {children}
    </div>
  );
}

/** One message in a thread (root or reply): identity + body, with an inline
    edit affordance and ⋮ Edit/Delete shown only to the message's author. The
    `trailing` slot adds extra right-aligned controls (e.g. a select checkbox). */
export function ThreadMessage({
  comment,
  canManage,
  onUpdate,
  onDelete,
  onResolve,
  onReopen,
  onSendToChat,
  trailing,
  hoverActions = false,
}: {
  comment: Comment;
  canManage: boolean;
  onUpdate: (text: string) => void | Promise<void>;
  onDelete: () => void | Promise<void>;
  /** When set, the ⋮ menu offers "Mark as done" (thread-level resolve). */
  onResolve?: () => void;
  /** When set, the ⋮ menu offers "Reopen" (resolved → open). */
  onReopen?: () => void;
  /** When set, the ⋮ menu offers "Send to chat" — sends this comment to the agent. */
  onSendToChat?: () => void;
  trailing?: ReactNode;
  /** Hide the ⋮ menu until the message is hovered (keyboard-focused / open too). */
  hoverActions?: boolean;
}) {
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState(comment.text);
  const editRef = useRef<HTMLDivElement>(null);

  // Bring the edit field fully into view so the user's text isn't half-hidden
  // below the scroll fold when they edit a message near the bottom.
  useEffect(() => {
    if (isEditing) editRef.current?.scrollIntoView({ block: "nearest" });
  }, [isEditing]);

  const save = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    void onUpdate(trimmed);
    setIsEditing(false);
  };
  const cancel = () => {
    setDraft(comment.text);
    setIsEditing(false);
  };

  if (isEditing) {
    return (
      // scroll-my-2 leaves room when scrolled into view so the focus ring of a
      // bottom message isn't clipped by the scroll edge.
      <div ref={editRef} className="scroll-my-2">
        <CommentIdentity
          author={comment.author}
          detached={comment.authorDetachedReason === "account_deleted"}
          createdAt={comment.createdAt}
        />
        <Textarea
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            // Enter saves (Shift+Enter = newline), Escape cancels.
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              save();
            }
            // Escape cancels the edit only — stop it bubbling to a host popover,
            // which would otherwise close the whole thread.
            if (e.key === "Escape") {
              e.stopPropagation();
              cancel();
            }
          }}
          className="mt-2 h-16 resize-none"
        />
      </div>
    );
  }

  const hasThreadActions = Boolean(onResolve || onReopen || onSendToChat);
  return (
    <div className={hoverActions ? "group/msg" : undefined}>
      <CommentIdentity
        author={comment.author}
        detached={comment.authorDetachedReason === "account_deleted"}
        createdAt={comment.createdAt}
      >
        {(canManage || hasThreadActions) && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Comment actions"
                onClick={(e) => e.stopPropagation()}
                className={
                  hoverActions
                    ? "opacity-0 transition-opacity focus-visible:opacity-100 group-hover/msg:opacity-100 data-[state=open]:opacity-100"
                    : undefined
                }
              >
                <MoreHorizontalIcon className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {onResolve && <DropdownMenuItem onSelect={onResolve}>Mark as done</DropdownMenuItem>}
              {onReopen && <DropdownMenuItem onSelect={onReopen}>Reopen</DropdownMenuItem>}
              {onSendToChat && <DropdownMenuItem onSelect={onSendToChat}>Send to chat</DropdownMenuItem>}
              {hasThreadActions && canManage && <DropdownMenuSeparator />}
              {canManage && (
                <>
                  <DropdownMenuItem onSelect={() => setIsEditing(true)}>Edit</DropdownMenuItem>
                  <DropdownMenuItem variant="destructive" onSelect={() => void onDelete()}>
                    Delete
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {trailing}
      </CommentIdentity>
      <p className="mt-0.5 break-words whitespace-pre-wrap text-sm leading-normal text-foreground">{comment.text}</p>
    </div>
  );
}

/** Compact input + send row for posting a reply. Shows the author avatar by
    default; `hideAvatar` drops it (the panel reply belongs to its thread's
    avatar, and the input should align with the content edge instead). */
export function ReplyComposer({
  currentUserName,
  onReply,
  autoFocus = false,
  hideAvatar = false,
}: {
  currentUserName: string | null;
  onReply: (text: string) => void | Promise<void>;
  autoFocus?: boolean;
  hideAvatar?: boolean;
}) {
  const [value, setValue] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  // Focus without the browser's scroll-into-view, so the thread doesn't jump
  // when the Reply field replaces the button (autoFocus would scroll it in).
  useEffect(() => {
    if (autoFocus) inputRef.current?.focus({ preventScroll: true });
  }, [autoFocus]);
  const submit = () => {
    const trimmed = value.trim();
    if (!trimmed) return;
    void onReply(trimmed);
    setValue("");
  };
  return (
    <div className="flex items-center gap-2">
      {!hideAvatar && (
        <Avatar size="sm">
          <AvatarFallback>{initials(currentUserName)}</AvatarFallback>
        </Avatar>
      )}
      <Input
        ref={inputRef}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            submit();
          }
        }}
        placeholder="Reply…"
        className="h-7 flex-1 text-sm"
      />
      <Button size="icon" aria-label="Send reply" disabled={!value.trim()} onClick={submit}>
        <ArrowRight className="size-3.5" />
      </Button>
    </div>
  );
}
