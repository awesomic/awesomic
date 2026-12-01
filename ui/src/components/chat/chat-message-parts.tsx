import { cva } from "class-variance-authority";
import { type ComponentProps, createContext, type ReactElement, type ReactNode, useContext } from "react";
import { formatLocalClock } from "../../lib/local-time";
import { cn } from "../../lib/utils";

/**
 * Message parts shared by the Agent chat and the Talent chat, so both chats
 * keep one author row and one client bubble instead of drifting copies.
 */

/**
 * True inside a chat where people talk to each other (a task a person assigned):
 * another person's message sits on the left in its own bubble, like any group chat,
 * while the viewer's stays on the right. Elsewhere every person's prompt is the
 * client side of an agent chat and sits on the right.
 */
const PeopleChatContext = createContext(false);
export const PeopleChatProvider = PeopleChatContext.Provider;

type MessageAuthor = "agent" | "self" | "other";
type MessageTone = "own" | "other" | "feed";
// The resolved side and tone of the message row the identity and bubble sit in.
const MessageRowContext = createContext<{ side: "start" | "end"; tone: MessageTone } | null>(null);

/** True for a person's message in a people chat: a note, which has no agent turn to roll back to. */
export function useIsPeopleChatNote(): boolean {
  const peopleChat = useContext(PeopleChatContext);
  const personRow = useContext(MessageRowContext) !== null;
  return peopleChat && personRow;
}

const messageRowVariants = cva("group min-w-0", {
  variants: {
    side: { start: "items-start", end: "items-end" },
    // `bubble`: the Agent chat column. `feed`: a people-chat list row — avatar column, then name,
    // time and text, everyone on the left, with a quiet hover tint.
    layout: {
      bubble: "flex flex-col gap-1",
      feed: "relative -mx-2 flex gap-2.5 rounded-lg px-2 py-1.5 transition-colors hover:bg-muted/50 phone:-mx-1 phone:px-1",
    },
  },
});

/**
 * One chat message row. A person's message sits on the right, except another
 * person's in a people chat, which sits on the left in an outlined bubble.
 * The `feed` layout puts every author on the left, with no bubble at all.
 */
export function ChatMessageRow({
  author,
  layout = "bubble",
  className,
  children,
  ...props
}: { author: MessageAuthor; layout?: "bubble" | "feed" } & ComponentProps<"div">): ReactElement {
  const peopleChat = useContext(PeopleChatContext);
  const feed = layout === "feed";
  const side = feed || author === "agent" || (peopleChat && author === "other") ? "start" : "end";
  const tone: MessageTone = feed ? "feed" : peopleChat && author === "other" ? "other" : "own";
  return (
    <MessageRowContext.Provider value={author === "agent" ? null : { side, tone }}>
      <div className={cn(messageRowVariants({ side, layout }), className)} data-chat-author={author} {...props}>
        {children}
      </div>
    </MessageRowContext.Provider>
  );
}

export function ChatMessageIdentity({
  side,
  avatar,
  label,
  createdAt,
  actions,
}: {
  side: "start" | "end";
  avatar: ReactNode;
  label: string;
  createdAt: string;
  /** Optional trailing slot (e.g. a hover menu). Fixed size so showing it never moves the row. */
  actions?: ReactNode;
}): ReactElement {
  const rowSide = useContext(MessageRowContext)?.side ?? side;
  return (
    <div
      // Joined, not `cn`: tailwind-merge reads `text-studio-chat-meta` (a size) as a colour and would
      // drop it in favour of `text-muted-foreground`.
      className={[
        "flex items-center gap-2 text-studio-chat-meta text-muted-foreground",
        rowSide === "end" ? "flex-row-reverse" : "",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {avatar}
      <span className="font-medium">{label}</span>
      <span className="text-muted-foreground/70">{formatLocalClock(createdAt)}</span>
      {actions ? (
        <span data-chat-message-actions="" className="flex size-6 shrink-0 items-center justify-center">
          {actions}
        </span>
      ) : null}
    </div>
  );
}

/**
 * An assistant reply's prose. The chat type scale is sized for a desktop pane; on a
 * phone the reply is the screen's main reading, so it steps up to the 16px body a
 * phone reads at. `!` because `.prose-chat-markdown` is unlayered and sets its own size.
 */
export const ASSISTANT_PROSE_CLASS = "prose-chat-markdown w-full min-w-0 max-w-prose phone:text-base/relaxed!";

// The tone sits right after the shape so an own bubble keeps its long-standing `rounded-2xl bg-muted` class run.
const CHAT_BUBBLE_BODY_CLASS =
  "px-4 py-2.5 text-sm leading-relaxed text-foreground phone:max-w-[85%] phone:px-3.5 phone:text-base";
const chatMessageBubbleVariants = cva("max-w-4/5 rounded-2xl", {
  variants: {
    tone: {
      own: `bg-muted ${CHAT_BUBBLE_BODY_CLASS}`,
      other: `border border-border bg-background ${CHAT_BUBBLE_BODY_CLASS}`,
      // A feed row has no bubble: the text sits flush under the author's name.
      feed: "max-w-full text-sm leading-relaxed text-foreground phone:text-base",
    },
  },
});

export function ChatMessageBubble({ children, className }: { children: ReactNode; className?: string }): ReactElement {
  const tone = useContext(MessageRowContext)?.tone ?? "own";
  return <div className={cn(chatMessageBubbleVariants({ tone }), className)}>{children}</div>;
}
