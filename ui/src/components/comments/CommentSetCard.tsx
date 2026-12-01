import { ChevronRight } from "lucide-react";
import type { ReactElement } from "react";
// Relative imports + inlined initials: this card is pulled into AgentChatView,
// whose bun test doesn't resolve the `@/` alias (AGENTS.md § Conditional gotchas).
import type { CommentChatSet } from "../../stores/comment-seen-store";
import { Avatar, AvatarFallback } from "../ui";

interface CommentSetCardProps {
  set: CommentChatSet;
  onOpen: () => void;
}

function initials(name: string): string {
  const words = name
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

/**
 * One feedback set in the chat timeline: stacked author avatars + "{names} left
 * N comments". Clicking jumps the preview to that generation and opens the
 * comments. Read sets stay in history, dimmed; unseen ones read at full weight.
 */
export function CommentSetCard({ set, onOpen }: CommentSetCardProps): ReactElement {
  const names = set.authors.map((a) => a.name).join(", ");
  return (
    <button
      type="button"
      onClick={onOpen}
      className={[
        "flex w-full items-center gap-2.5 rounded-md border border-border bg-app-bg px-3 py-2 text-left text-studio-chat-ui text-foreground transition-colors hover:bg-surface",
        set.hasUnseen ? "" : "opacity-60",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <span className="-space-x-2 flex shrink-0">
        {set.authors
          .filter((author) => !author.detached)
          .map((author) => (
            <Avatar key={author.key} size="sm" className="ring-2 ring-app-bg">
              <AvatarFallback>{initials(author.name)}</AvatarFallback>
            </Avatar>
          ))}
      </span>
      <span className="min-w-0 flex-1 truncate">
        <span className="font-medium text-foreground">{names}</span>
        <span className="text-text-muted">
          {" "}
          left {set.count} {set.count === 1 ? "comment" : "comments"}
        </span>
      </span>
      <ChevronRight className="size-4 shrink-0 text-text-muted" />
    </button>
  );
}
