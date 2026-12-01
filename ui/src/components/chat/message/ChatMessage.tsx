import { cva } from "class-variance-authority";
import { Copy, MoreHorizontal, Pencil, Reply, Trash2 } from "lucide-react";
import { type ComponentProps, memo, type ReactElement, type ReactNode, useMemo, useRef } from "react";
import { pinOf } from "@/components/chats/pin-state";
import { PushPinIcon, PushPinOffIcon } from "@/components/icons";
import { ChatProviderLogo } from "@/components/project/chat-status-marker";
import { agentDisplayLabel } from "@/lib/agent-display-label";
import type { AgentProvider } from "@/lib/agent-models";
import { formatLocalClock } from "@/lib/local-time";
import type { Msg } from "../../../api/chat-v1-types";
import { PersonCard } from "../../chats/PersonCard";
import { ChatPersonAvatar } from "../../project/generation-byline";
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Separator,
} from "../../ui";
import { AssistantMarkdown } from "../assistant-markdown";
import { ASSISTANT_PROSE_CLASS, ChatMessageBubble, ChatMessageRow } from "../chat-message-parts";
import { MessageAttachmentGroup } from "../UserMessageContent";
import { ChatReplyQuote } from "./ChatReplyQuote";
import { chatMessagePromptAttachments } from "./message-attachments";
import { messageActions } from "./message-model";

// The profile-card trigger around a name carries padding; this offset lines the name up with the text.
const nameOffsetVariants = cva("min-w-0", {
  variants: { card: { true: "-ms-1 phone:-my-3 phone:-ms-1.5", false: "" } },
});

// A row briefly lit after "go to message" (a reply's quote) so the eye lands on it.
const feedRowVariants = cva("transition-colors duration-700", {
  variants: {
    continued: { true: "py-0.5", false: "" },
    highlighted: { true: "bg-accent", false: "" },
  },
});

// The row's actions: hidden until the row is hovered or focused; always shown on touch screens and while open.
// With Reply or Pin available it is a bordered pill (Reply, Pin, "…") on a mouse, plain "…" on touch.
const hoverBarVariants = cva(
  "absolute flex items-center opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 has-data-[state=open]:opacity-100 pointer-coarse:opacity-100",
  {
    variants: {
      pill: {
        true: "end-2 top-1.5 gap-0.5 rounded-full border bg-background p-0.5 pointer-coarse:end-1.5 pointer-coarse:top-1 pointer-coarse:border-transparent pointer-coarse:bg-transparent pointer-coarse:p-0",
        false: "end-1.5 top-1",
      },
    },
  },
);

// A follow-up row has no name line, so its text keeps clear of the "…" menu at the row's corner.
const feedBodyVariants = cva("flex min-w-0 flex-1 flex-col gap-0.5", {
  // With a mouse the hover pill holds the Reply and Pin icons and "…"; the text keeps clear of it.
  variants: { continued: { true: "pe-8 pointer-fine:pe-24", false: "" } },
});

// "Pinned" sits on the name line beside the time; a follow-up row has none, so it goes under the text.
const pinnedMarkVariants = cva("flex shrink-0 items-center gap-1 text-xs text-muted-foreground", {
  variants: { continued: { true: "self-start", false: "self-center" } },
});

/** Existing rich agent rows use the same frame while retaining their tool/file children. */
export function ChatMessageFrame(props: ComponentProps<typeof ChatMessageRow>): ReactElement {
  return <ChatMessageRow {...props} />;
}

export interface ChatMessageProps {
  message: Msg;
  viewerId: string | null;
  readOnly?: boolean;
  groupOwner?: boolean;
  sessionId?: string | null;
  onEdit?: (message: Msg) => void;
  onDelete?: (message: Msg) => void;
  onCopy?: (text: string) => void;
  /** Starts a reply to this message in the composer. */
  onReply?: (message: Msg) => void;
  /** Pins the message to its chat, or unpins it when it is pinned. */
  onTogglePin?: (message: Msg) => void;
  /** A reply's quote was clicked: bring the original into view. */
  onOpenMessage?: (messageId: string) => void;
  /** The message just jumped to from a quote. */
  highlightedId?: string | null;
  /** Agent/run content stays editable and uses its existing renderer. */
  runSlot?: (message: Msg) => ReactNode;
  bodySlot?: ReactNode;
  /** The people chat the message is in. With it, a person's avatar and name open their profile card. */
  chatId?: string;
  /** The other person when that chat is a DM, so their card offers no "Message". */
  dmPeerId?: string | null;
  /** A follow-up from the same author: no avatar or name row, only the text under the previous one. */
  continued?: boolean;
}
export const ChatMessage = memo(function ChatMessage({
  message,
  viewerId,
  readOnly = false,
  groupOwner = false,
  sessionId = null,
  onEdit,
  onDelete,
  onCopy,
  onReply,
  onTogglePin,
  onOpenMessage,
  highlightedId = null,
  runSlot,
  bodySlot,
  chatId,
  dmPeerId = null,
  continued = false,
}: ChatMessageProps): ReactElement {
  const person = message.author?.kind === "person" ? message.author : null;
  const agent = message.author?.kind === "agent" ? message.author : null;
  const own = person !== null && person.id === viewerId;
  const actions = messageActions(message, viewerId, groupOwner);
  // Stable per message so the memoized markdown body is not rebuilt on every list render.
  const mentionNames = useMemo(
    () => (message.mentions.length > 0 ? message.mentions.map((mention) => mention.name) : undefined),
    [message.mentions],
  );
  // Set when Reply is picked from the "…" menu, so closing the menu leaves focus in the composer.
  const replyChosen = useRef(false);
  const canReply = Boolean(actions.reply && onReply);
  const canPin = Boolean(actions.pin && onTogglePin);
  const pinned = Boolean(pinOf(message)) && !message.deleted;
  const pinnedMark = (
    <span className={pinnedMarkVariants({ continued })}>
      <PushPinIcon className="size-3" />
      Pinned
    </span>
  );
  if (message.source === "system")
    return (
      <div role="note" className="py-2 text-center text-xs text-muted-foreground" data-message-id={message.id}>
        {message.body}
      </div>
    );
  const label = own ? "You" : (person?.name ?? (agent ? agentDisplayLabel(agent) : "Agent"));
  const attachments = message.deleted ? [] : chatMessagePromptAttachments(message.attachments);
  // A files-only message draws just its files, without an empty text line.
  const showBody = message.deleted || message.body.length > 0 || bodySlot !== undefined || attachments.length === 0;
  const body = message.deleted ? (
    <p className="italic text-muted-foreground">Message deleted</p>
  ) : person && bodySlot === undefined && message.body.length === 0 && attachments.length === 0 ? (
    // A files-only message whose files this reader cannot get: removed, or in a project they cannot open.
    <p className="italic text-muted-foreground">Files not available</p>
  ) : (
    (bodySlot ?? (
      <AssistantMarkdown
        text={message.body}
        sessionId={sessionId}
        onFileClick={undefined}
        {...(person && mentionNames ? { mentions: mentionNames } : {})}
      />
    ))
  );
  // The name opens the person's profile card; one trigger per message keeps the tab order short.
  const withCard = (node: ReactNode) =>
    person && chatId ? (
      <PersonCard person={person} chatId={chatId} dmPeerId={dmPeerId}>
        {node}
      </PersonCard>
    ) : (
      node
    );
  const avatar = person ? (
    <ChatPersonAvatar name={person.name} avatarUrl={person.avatarUrl} className="size-7!" />
  ) : agent ? (
    <span className="flex size-7 items-center justify-center">
      <ChatProviderLogo provider={agent.provider as AgentProvider} running={false} unread={false} />
    </span>
  ) : null;
  return (
    <ChatMessageFrame
      author={person ? (own ? "self" : "other") : "agent"}
      layout="feed"
      className={feedRowVariants({ continued, highlighted: highlightedId === message.id })}
      data-message-id={message.id}
      data-continued={continued || undefined}
    >
      {/* A follow-up from the same author keeps the avatar column empty, so its text lines up. */}
      <div className="w-7 shrink-0 pt-0.5">{continued ? null : avatar}</div>
      <div className={feedBodyVariants({ continued })}>
        {continued ? null : (
          <div className="flex min-w-0 items-baseline gap-2 pe-8 pointer-fine:pe-24">
            {/* The profile trigger has its own padding (and a 44px touch height on phones); pull it back so
                the name starts on the same line as the message text. */}
            <span className={nameOffsetVariants({ card: Boolean(person && chatId) })}>
              {withCard(<span className="truncate text-sm font-semibold text-foreground">{label}</span>)}
            </span>
            {agent ? (
              <Badge variant="outline" className="shrink-0">
                Agent
              </Badge>
            ) : null}
            <time dateTime={message.createdAt} className="shrink-0 text-xs text-muted-foreground">
              {formatLocalClock(message.createdAt)}
            </time>
            {pinned ? pinnedMark : null}
          </div>
        )}
        {message.replyTo && !message.deleted ? <ChatReplyQuote quote={message.replyTo} onOpen={onOpenMessage} /> : null}
        {/* Positioned so the text stays above the name's taller phone touch target where they overlap. */}
        {!showBody ? null : person ? (
          <div className="relative min-w-0">
            <ChatMessageBubble>{body}</ChatMessageBubble>
          </div>
        ) : (
          <div className="relative min-w-0">
            <div className={ASSISTANT_PROSE_CLASS}>{body}</div>
          </div>
        )}
        {attachments.length > 0 ? <MessageAttachmentGroup attachments={attachments} onFileClick={undefined} /> : null}
        {message.editedAt && !message.deleted ? <span className="text-xs text-muted-foreground">Edited</span> : null}
        {/* A follow-up row has no name line to carry the mark, so it sits under the text. */}
        {pinned && continued ? pinnedMark : null}
        {runSlot?.(message)}
      </div>
      {message.deleted || readOnly ? null : (
        <div className={hoverBarVariants({ pill: canReply || canPin })}>
          {/* With a mouse: Reply and Pin icons beside "…". Touch screens keep only "…", which also holds both. */}
          {canReply || canPin ? (
            <>
              {canReply ? (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="rounded-full pointer-coarse:hidden"
                  aria-label={own ? "Reply to your message" : `Reply to ${label}`}
                  onClick={() => onReply?.(message)}
                >
                  <Reply />
                </Button>
              ) : null}
              {canPin ? (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="rounded-full pointer-coarse:hidden"
                  aria-label={pinned ? "Unpin message" : "Pin message"}
                  onClick={() => onTogglePin?.(message)}
                >
                  {pinned ? <PushPinOffIcon className="size-3" /> : <PushPinIcon className="size-3" />}
                </Button>
              ) : null}
              <Separator
                orientation="vertical"
                className="data-vertical:h-4 data-vertical:self-center pointer-coarse:hidden"
              />
            </>
          ) : null}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className="rounded-full"
                aria-label={own ? "Actions for your message" : `Actions for ${label}'s message`}
              >
                <MoreHorizontal />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              onCloseAutoFocus={(event) => {
                // After Reply the composer has taken focus; the menu must not pull it back to "…".
                if (!replyChosen.current) return;
                replyChosen.current = false;
                event.preventDefault();
              }}
            >
              {/* A mouse has the Reply and Pin icons beside "…"; only touch screens list them here. */}
              {canReply ? (
                <DropdownMenuItem
                  className="pointer-fine:hidden"
                  onSelect={() => {
                    replyChosen.current = true;
                    onReply?.(message);
                  }}
                >
                  <Reply />
                  Reply
                </DropdownMenuItem>
              ) : null}
              {canPin ? (
                <DropdownMenuItem className="pointer-fine:hidden" onSelect={() => onTogglePin?.(message)}>
                  {pinned ? <PushPinOffIcon /> : <PushPinIcon />}
                  {pinned ? "Unpin" : "Pin to chat"}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem
                onSelect={() => {
                  if (onCopy) onCopy(message.body);
                  else void navigator.clipboard.writeText(message.body);
                }}
              >
                <Copy />
                Copy text
              </DropdownMenuItem>
              {actions.edit && onEdit ? (
                <DropdownMenuItem onSelect={() => onEdit(message)}>
                  <Pencil />
                  Edit
                </DropdownMenuItem>
              ) : null}
              {actions.delete && onDelete ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onSelect={() => onDelete(message)}>
                    <Trash2 />
                    Delete
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
    </ChatMessageFrame>
  );
});
