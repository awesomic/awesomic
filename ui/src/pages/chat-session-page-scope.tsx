import type { ComponentType, ReactElement } from "react";
import { useParams } from "react-router-dom";
import { ChatSessionScope } from "@/stores/chat-session-store";

/**
 * Wraps a `/tasks/:taskId` page in its chat's own live session store. Every
 * page of one chat (the chat and its view tabs) shares that store; a different
 * chat on screen beside it keeps its own.
 */
export function withTaskChatSessionScope<P extends object>(Page: ComponentType<P>): ComponentType<P> {
  function TaskChatSessionScope(props: P): ReactElement {
    const { taskId } = useParams<{ taskId: string }>();
    return (
      <ChatSessionScope scopeKey={taskId}>
        <Page {...props} />
      </ChatSessionScope>
    );
  }
  return TaskChatSessionScope;
}
