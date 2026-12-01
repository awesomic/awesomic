import { type ReactElement, useEffect, useRef, useState } from "react";
import { startChatTurn } from "../../../api/chat-agent";
import type { ChatDetail, Msg } from "../../../api/chat-v1-types";
import { getMentionCandidates, sendChatMessage } from "../../../api/chats";
import { secureUuid } from "../../../utils/uuid";
import { ChatReplyBar } from "../../chat/message/ChatReplyQuote";
import type { ChipEffort } from "./AgentChip";
import {
  type ChatDraftAttempt,
  chatDraftAgent,
  chatDraftNeedsProject,
  isDisconnectedDmError,
  submitChatDraft,
} from "./chat-draft";
import { MessageComposer, type MessageComposerSource } from "./MessageComposer";
import { chatAttachTarget } from "./use-chat-composer-attachments";

/** Group/DM/thread surface: voice everywhere, files in group chats, their threads and DMs. */
export function ChatComposer({
  chat,
  disabled = false,
  placeholder = "Write a message…",
  onSent,
  onOpenThread,
  prefill,
  replyTo = null,
  replyFocus,
  onCancelReply,
  initialAgent,
  onProjectRequired,
}: {
  chat: ChatDetail;
  disabled?: boolean;
  placeholder?: string;
  onSent: (message: Msg) => void;
  onOpenThread?: (id: string) => void;
  /** Text put into an empty draft on request, e.g. "Hi 👋" from the empty chat's "Say hi". */
  prefill?: { id: number; text: string } | undefined;
  /** The message being answered; sent with the draft and shown above it until sent or cancelled. */
  replyTo?: Msg | null;
  /** Changes on every Reply press; the composer takes focus each time. */
  replyFocus?: number;
  onCancelReply?: () => void;
  /** Asks for a project before an agent call in a group without one; null keeps the draft. */
  onProjectRequired?: () => Promise<ChatDetail | null>;
  /** The agent model a group just made with one opens with. */
  initialAgent?: { model: string; effort: ChipEffort } | undefined;
}): ReactElement {
  const [disconnected, setDisconnected] = useState(false);
  const attempt = useRef<ChatDraftAttempt | null>(null);
  const currentChat = useRef(chat.id);
  currentChat.current = chat.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: changing chat resets its retry and disconnected state.
  useEffect(() => {
    setDisconnected(false);
    attempt.current = null;
  }, [chat.id]);
  const dm = chat.kind === "dm";
  const source: MessageComposerSource = {
    key: chat.id,
    placeholder,
    projectName: chat.project?.name ?? "this project",
    peopleOnly: dm,
    candidates: async (query) =>
      (await getMentionCandidates(chat.id, query)).filter((row) => !dm || row.kind === "person"),
    attachTarget: chatAttachTarget(chat),
    voiceProjectId: chat.project?.id ?? null,
    submit: async ({ text, mentions, agent, attachments }) => {
      const chatId = chat.id;
      const replyToMessageId = replyTo?.chatId === chatId ? replyTo.id : null;
      const turn = chatDraftAgent(chat, agent, text);
      if (turn && !text.trim()) throw new Error("Write a message for the agent.");
      if (chatDraftNeedsProject(chat, turn)) {
        const connected = await onProjectRequired?.();
        // The picker answers null when the viewer leaves the chat; never resume against another one.
        if (!connected?.project || connected.id !== chatId || currentChat.current !== chatId) return false;
      }
      const mentionedUserIds = mentions.map((person) => person.id);
      try {
        // Uploads finish before the message exists, so it never points at a missing file.
        const attachmentIds = await attachments();
        const fingerprint = JSON.stringify([chatId, text, mentionedUserIds, attachmentIds, replyToMessageId]);
        if (attempt.current?.fingerprint !== fingerprint) attempt.current = { fingerprint, id: secureUuid() };
        const result = await submitChatDraft(
          attempt.current,
          chatId,
          text,
          mentionedUserIds,
          attachmentIds,
          turn,
          { send: sendChatMessage, run: startChatTurn },
          replyToMessageId,
        );
        if (currentChat.current !== chatId) return false;
        onSent(result.message);
        if (result.threadId && result.threadId !== chatId) onOpenThread?.(result.threadId);
        attempt.current = null;
        return true;
      } catch (cause) {
        if (dm && isDisconnectedDmError(cause)) {
          if (currentChat.current === chatId) setDisconnected(true);
          return false;
        }
        throw cause;
      }
    },
  };
  return (
    <MessageComposer
      source={source}
      prefill={prefill}
      initialAgent={initialAgent}
      disabled={disabled || disconnected}
      header={replyTo && onCancelReply ? <ChatReplyBar message={replyTo} onCancel={onCancelReply} /> : null}
      focusRequest={replyTo ? (replyFocus ?? replyTo.id) : null}
      onEscape={() => {
        if (!replyTo || !onCancelReply) return false;
        onCancelReply();
        return true;
      }}
      footer={
        disconnected ? (
          <p role="status" className="text-sm text-muted-foreground">
            You can’t message {chat.dmPeer?.name ?? "this person"} anymore. Your conversation history is still
            available.
          </p>
        ) : null
      }
    />
  );
}
