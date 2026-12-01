import { chatMentionsToPlainText } from "@/shared/chat-mentions.ts";
import {
  PUSH_APP_TITLE,
  renderTaskPushPayload,
  type TaskPushContent,
  taskPushRoute,
  truncatePushLine,
} from "./task-settlement-payload.ts";

const PRIVATE_MENTION_BODY = "You were mentioned in a chat.";
const UNNAMED_AUTHOR = "A teammate";

export interface RenderTaskMentionPayloadInput {
  taskId: string;
  taskTitle: string | null;
  authorName: string | null;
  hidePreview: boolean;
  publicAppUrl: string;
}

/** Display copy for a mention push: who tagged you, in which chat. A private device sees neither. */
export function renderTaskMentionNotification(input: RenderTaskMentionPayloadInput): TaskPushContent {
  const route = taskPushRoute(input.taskId, input.publicAppUrl);
  if (input.hidePreview) return { title: PUSH_APP_TITLE, body: PRIVATE_MENTION_BODY, route };
  const authorName = input.authorName?.trim() ?? "";
  const author = authorName ? truncatePushLine(authorName) : UNNAMED_AUTHOR;
  const chatTitle = chatMentionsToPlainText(input.taskTitle ?? "").trim();
  return {
    title: `${author} mentioned you`,
    body: chatTitle ? truncatePushLine(chatTitle) : PRIVATE_MENTION_BODY,
    route,
  };
}

export function renderTaskMentionPayload(input: RenderTaskMentionPayloadInput): string {
  return renderTaskPushPayload(renderTaskMentionNotification(input));
}
