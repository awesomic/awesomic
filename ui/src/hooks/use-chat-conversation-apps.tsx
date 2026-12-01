import { useMemo } from "react";
import type { AgentEventEnvelope, AgentSessionStatus } from "@/api/agent-session";
import { useChatAppIdentities } from "@/hooks/use-app-identities";
import { useServerPendingQuestions } from "@/hooks/use-server-pending-questions";
import { projectTaskConversationPresentation, type TaskConversationLiveWindow } from "@/hooks/use-task-conversation";
import type { TaskConversationTaskState } from "@/stores/task-conversation-store";

type ChatConversationApps = ReturnType<typeof projectTaskConversationPresentation>;

/**
 * A chat's connected apps on the chat page: the conversation presentation,
 * re-derived once app names and logos arrive (so a work summary reads "Used
 * Hacker News", not the slug).
 */
export function useChatConversationApps(
  taskConversation: TaskConversationTaskState | null,
  envelopes: readonly AgentEventEnvelope[],
  status: AgentSessionStatus | null,
  liveWindow: TaskConversationLiveWindow,
): ChatConversationApps {
  const appDirectoryRevision = useChatAppIdentities(envelopes);
  const serverPendingQuestions = useServerPendingQuestions(taskConversation?.activeSessionId ?? null, status);
  // biome-ignore lint/correctness/useExhaustiveDependencies: appDirectoryRevision re-derives app labels once names arrive
  const presentation = useMemo(
    () => projectTaskConversationPresentation(taskConversation, envelopes, status, serverPendingQuestions, liveWindow),
    [status, envelopes, taskConversation, serverPendingQuestions, liveWindow, appDirectoryRevision],
  );
  return presentation;
}
