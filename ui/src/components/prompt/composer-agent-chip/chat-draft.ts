import type { ChatTurnInput } from "../../../api/chat-agent";
import type { Msg } from "../../../api/chat-v1-types";
import type { SendChatMessageInput } from "../../../api/chats";
/**
 * The agent a send starts: the picked @agent chip, or in an agent thread its
 * own agent (the server keeps the thread's provider and model) when the reply has
 * words for it; a files-only thread reply is a plain message. DMs never run one.
 */
export function chatDraftAgent(
  chat: { kind: string; canRunAgents?: boolean },
  picked: Omit<ChatTurnInput, "messageId"> | null,
  text: string,
): Omit<ChatTurnInput, "messageId"> | null {
  if (chat.kind === "dm") return null;
  if (picked) return picked;
  return chat.kind === "thread" && chat.canRunAgents !== false && text.trim() ? {} : null;
}
/** An agent call in a group without a project waits for someone to connect one first. */
export function chatDraftNeedsProject(
  chat: { kind: string; project: { id: string } | null },
  turn: Omit<ChatTurnInput, "messageId"> | null,
): boolean {
  return turn !== null && chat.kind === "group_chat" && chat.project === null;
}
export interface ChatDraftAttempt {
  fingerprint: string;
  id: string;
  message?: Msg;
}
/** Retain a committed root when turn admission fails; retry never posts a second message. */
export async function submitChatDraft(
  attempt: ChatDraftAttempt,
  chatId: string,
  body: string,
  mentionedUserIds: string[],
  attachmentFileIds: string[],
  agent: Omit<ChatTurnInput, "messageId"> | null,
  deps: {
    send: (id: string, input: SendChatMessageInput) => Promise<{ message: Msg }>;
    run: (id: string, input: ChatTurnInput) => Promise<{ threadId: string }>;
  },
  /** The earlier message of the same chat this one answers. */
  replyToMessageId: string | null = null,
): Promise<{ message: Msg; threadId?: string }> {
  const message =
    attempt.message ??
    (
      await deps.send(chatId, {
        id: attempt.id,
        body,
        mentionedUserIds,
        ...(attachmentFileIds.length ? { attachments: attachmentFileIds.map((fileId) => ({ fileId })) } : {}),
        ...(replyToMessageId ? { replyToMessageId } : {}),
      })
    ).message;
  attempt.message = message;
  const turn = agent ? await deps.run(chatId, { ...agent, messageId: message.id }) : null;
  return { message, ...(turn ? { threadId: turn.threadId } : {}) };
}

/** The DM remains readable after disconnect; only sending is disabled. */
export function isDisconnectedDmError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("status" in error) || error.status !== 403 || !("body" in error))
    return false;
  const body = error.body;
  return !!body && typeof body === "object" && "code" in body && body.code === "NOT_CONNECTED";
}
