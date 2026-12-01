interface Measurable {
  getBoundingClientRect(): DOMRect;
}

import { type RefObject, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Comment, CommentStatus, CommentViewport } from "@/api/types";
import { CheckIcon, XMarkIcon } from "@/components/icons";
import { Button, Popover, PopoverAnchor, PopoverContent, Textarea } from "@/components/ui";
import { useBreakpoint } from "@/hooks/use-breakpoint";
import { ACTION_BUTTON, ReplyComposer, ThreadMessage } from "./thread-parts";

// Popover footer buttons stretch to the field width (two side by side).
const ACTION_BUTTON_FULL = `${ACTION_BUTTON} flex-1`;

interface NewCommentPopoverProps {
  mode: "new";
  anchorRef: RefObject<HTMLDivElement | null>;
  nodeId?: string | null;
  viewport?: CommentViewport;
  onSubmit: (text: string) => void;
  /** Omitted when the user cannot run the agent in this chat. */
  onSendToChat?: (text: string) => void;
  onClose: () => void;
}

interface ExistingCommentPopoverProps {
  mode: "existing";
  comment: Comment;
  replies: Comment[];
  currentUserName: string | null;
  currentUserId: string | null;
  isAdmin?: boolean;
  anchorRef: RefObject<HTMLDivElement | null>;
  onUpdateComment: (id: string, text: string) => void | Promise<void>;
  onChangeStatus: (status: CommentStatus) => void;
  onDeleteComment: (id: string) => void | Promise<void>;
  /** Omitted when the user cannot run the agent in this chat. */
  onSendToChat?: () => void;
  onReply: (text: string) => void | Promise<void>;
  onClose: () => void;
}

type CommentPopoverProps = NewCommentPopoverProps | ExistingCommentPopoverProps;

export function CommentPopover(props: CommentPopoverProps) {
  const { anchorRef, onClose } = props;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState("");
  const { isMobile } = useBreakpoint();

  useEffect(() => {
    if (props.mode === "new") textareaRef.current?.focus();
  }, [props.mode]);

  const handleNewSubmit = () => {
    const trimmed = text.trim();
    if (!trimmed || props.mode !== "new") return;
    props.onSubmit(trimmed);
  };

  const sendNewToChat = props.mode === "new" ? props.onSendToChat : undefined;
  const handleNewSendToChat = sendNewToChat
    ? () => {
        const trimmed = text.trim();
        if (trimmed) sendNewToChat(trimmed);
      }
    : undefined;

  const body =
    props.mode === "new" ? (
      <ComposeBody
        title="Comment"
        text={text}
        setText={setText}
        textareaRef={textareaRef}
        onClose={onClose}
        handleSubmit={handleNewSubmit}
        handleSendToChat={handleNewSendToChat}
        submitLabel="Add comment"
      />
    ) : (
      <ExistingThread props={props} />
    );

  // Mobile: bottom-sheet. Radix Popover anchor positioning is desktop-only, so
  // portal manually. stopPropagation keeps ArtifactCanvas's pointerdown from
  // seeing a target outside [data-comment-overlay] and exiting comment mode.
  if (isMobile) {
    if (typeof document === "undefined") return null;
    return createPortal(
      <div
        role="dialog"
        style={{ position: "fixed", left: 0, right: 0, bottom: 0, zIndex: 1000 }}
        className="rounded-t-2xl border bg-popover p-4 pb-[max(1rem,env(safe-area-inset-bottom))] text-popover-foreground shadow-lg"
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
      >
        {body}
      </div>,
      document.body,
    );
  }

  return (
    <Popover
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <PopoverAnchor virtualRef={anchorRef as RefObject<Measurable>} />
      <PopoverContent
        side="right"
        align="start"
        sideOffset={12}
        collisionPadding={12}
        avoidCollisions
        // `.cn-popover-content` bakes in `flex flex-col gap-4 p-2.5`; override with
        // important utilities so the explicit mt-* gaps below aren't doubled by the
        // base flex gap, and the padding is the requested 16px.
        className="w-72 gap-0! p-4!"
        // A new comment opens ready to type: Radix would otherwise focus the first
        // control (Close) and leave the field unfocused.
        onOpenAutoFocus={(e) => {
          if (props.mode !== "new") return;
          e.preventDefault();
          textareaRef.current?.focus();
        }}
        onEscapeKeyDown={(e) => {
          // Escape while editing a message or typing a reply should cancel/clear
          // that field, not dismiss the whole thread.
          const active = document.activeElement;
          if (active instanceof HTMLElement && (active.tagName === "TEXTAREA" || active.tagName === "INPUT")) {
            e.preventDefault();
          }
        }}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        // React events bubble through the React tree even out of a portal —
        // without this, ArtifactCanvas's pointerdown sees the target outside
        // [data-comment-overlay] (popover is in document.body) and exits mode.
        onPointerDown={(e) => e.stopPropagation()}
      >
        {body}
      </PopoverContent>
    </Popover>
  );
}

/** New comment, or editing an existing one: title + ✕, textarea, action row. */
function ComposeBody({
  title,
  text,
  setText,
  textareaRef,
  onClose,
  handleSubmit,
  handleSendToChat,
  submitLabel,
}: {
  title: string;
  text: string;
  setText: (v: string) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onClose: () => void;
  handleSubmit: () => void;
  handleSendToChat?: (() => void) | undefined;
  submitLabel: string;
}) {
  const canSubmit = Boolean(text.trim());
  return (
    <>
      {/* Icon cluster floats so the header's flow height equals the title line —
          keeps the 16px top / 12px bottom title gaps exact. */}
      <div className="relative flex items-center gap-2">
        <span className="font-heading text-sm font-medium text-foreground">{title}</span>
        <div className="absolute top-1/2 right-0 flex -translate-y-1/2 items-center gap-0.5">
          <Button variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}>
            <XMarkIcon className="size-4" />
          </Button>
        </div>
      </div>
      <Textarea
        ref={textareaRef}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) handleSubmit();
        }}
        placeholder="Leave a comment…"
        className="mt-3 h-24 resize-none"
      />
      <div className="mt-3 flex items-center gap-2">
        <Button size="sm" className={ACTION_BUTTON_FULL} disabled={!canSubmit} onClick={handleSubmit}>
          {submitLabel}
        </Button>
        {handleSendToChat && (
          <Button
            variant="secondary"
            size="sm"
            className={ACTION_BUTTON_FULL}
            disabled={!canSubmit}
            onClick={handleSendToChat}
          >
            Send to chat
          </Button>
        )}
      </div>
    </>
  );
}

/** Opened on an existing comment: a scrollable message thread with a pinned
    reply composer and action footer so the buttons stay reachable when the
    thread grows long. */
function ExistingThread({ props }: { props: ExistingCommentPopoverProps }) {
  const { comment, replies, currentUserId, currentUserName, isAdmin } = props;
  const isResolved = comment.status === "resolved";
  const scrollRef = useRef<HTMLDivElement>(null);

  const canManage = (c: Comment): boolean => {
    if (isAdmin) return true;
    if (c.authorId && currentUserId) return c.authorId === currentUserId;
    if (c.author && currentUserName) return c.author === currentUserName;
    return false;
  };

  const messages = [comment, ...replies];

  // Keep the newest message in view: posting a reply grows the thread, so scroll
  // to the bottom instead of leaving the just-sent message below the fold.
  const prevCount = useRef(messages.length);
  useEffect(() => {
    const el = scrollRef.current;
    if (el && messages.length > prevCount.current) el.scrollTop = el.scrollHeight;
    prevCount.current = messages.length;
  }, [messages.length]);

  return (
    <>
      {/* Scroll the messages so a long thread never pushes the composer/footer
          off-screen. Symmetric -mx/px keeps the scrollbar out of the content and
          gives the inline-edit field room so its border/ring isn't clipped (an
          overflow-y container also clips overflow-x). */}
      <div ref={scrollRef} className="-mx-2 max-h-96 space-y-3.5 overflow-y-auto px-2 pb-2">
        {messages.map((message) => (
          <ThreadMessage
            key={message.id}
            comment={message}
            canManage={canManage(message)}
            onUpdate={(value) => props.onUpdateComment(message.id, value)}
            onDelete={() => props.onDeleteComment(message.id)}
          />
        ))}
      </div>

      <ReplyComposer currentUserName={currentUserName} onReply={props.onReply} />

      {isResolved ? (
        <div className="mt-3 flex items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            className={ACTION_BUTTON_FULL}
            onClick={() => props.onChangeStatus("open")}
          >
            Reopen
          </Button>
        </div>
      ) : (
        <div className="mt-3 flex items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            className={ACTION_BUTTON_FULL}
            onClick={() => props.onChangeStatus("resolved")}
          >
            <CheckIcon className="size-3.5" />
            Mark as done
          </Button>
          {props.onSendToChat && (
            <Button size="sm" className={ACTION_BUTTON_FULL} onClick={props.onSendToChat}>
              Send to chat
            </Button>
          )}
        </div>
      )}
    </>
  );
}
