import { Reply, X } from "lucide-react";
import type { ReactElement } from "react";
import type { MessageReplyQuote, Msg } from "../../../api/chat-v1-types";
import { Button } from "../../ui";

/** One line of a message for the composer's "Replying to" bar: whitespace collapsed, CSS truncates the rest. */
export function replyDraftExcerpt(message: Msg): string {
  const text = message.body.replace(/\s+/g, " ").trim();
  if (text) return text;
  return message.attachments?.length
    ? message.attachments.length === 1
      ? "1 file"
      : `${message.attachments.length} files`
    : "";
}

/**
 * The quoted original above a reply's text; a deleted original says so and goes nowhere. Without
 * `onOpen` (a thread's pinned root, whose original sits in the parent chat) it is plain text.
 */
export function ChatReplyQuote({
  quote,
  onOpen,
}: {
  quote: MessageReplyQuote;
  onOpen?: ((messageId: string) => void) | undefined;
}): ReactElement {
  if (quote.deleted)
    return (
      <p className="mb-0.5 border-s-2 border-border ps-2 text-xs italic text-muted-foreground">
        Original message was deleted
      </p>
    );
  const line = (
    <span className="flex min-w-0 max-w-full items-baseline gap-1 border-s-2 border-border ps-2 transition-colors group-hover/quote:border-primary/50">
      <span className="shrink-0 font-medium text-foreground">{quote.authorName}</span>
      <span className="min-w-0 truncate">{quote.excerpt || "Files"}</span>
    </span>
  );
  if (!onOpen) return <p className="mb-0.5 flex min-w-0 text-xs text-muted-foreground">{line}</p>;
  return (
    <Button
      type="button"
      variant="quote"
      size="media"
      className="group/quote mb-0.5"
      aria-label={`Go to ${quote.authorName ? `${quote.authorName}'s message` : "the original message"}: ${quote.excerpt || "Files"}`}
      onClick={() => onOpen(quote.id)}
    >
      {line}
    </Button>
  );
}

/** Above the composer while a reply is being written: who it answers, and a way out (✕ or Escape). */
export function ChatReplyBar({ message, onCancel }: { message: Msg; onCancel: () => void }): ReactElement {
  const author = message.author?.kind === "person" ? message.author.name : "Agent";
  return (
    <div className="flex w-full min-w-0 items-center gap-2 text-xs font-normal text-muted-foreground" data-reply-bar>
      <Reply className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 truncate">
        Replying to <span className="font-medium text-foreground">{author}</span>
        {replyDraftExcerpt(message) ? ` · ${replyDraftExcerpt(message)}` : null}
      </span>
      <Button type="button" variant="ghost" size="icon-xs" aria-label="Cancel reply" onClick={onCancel}>
        <X />
      </Button>
    </div>
  );
}
