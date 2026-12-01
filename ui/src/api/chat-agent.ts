import type { AgentEventEnvelope, AgentProvider } from "./agent-session";
import type { Msg, RunSummary } from "./chat-v1-types";
import { request } from "./client";
import type { TaskConversationItem } from "./task-conversation";
export interface ChatTurnInput {
  messageId: string;
  provider?: AgentProvider;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh";
}
export const startChatTurn = (id: string, body: ChatTurnInput) =>
  request<{ threadId: string; turnId: string; queued: boolean }>(`/chats/${id}/turns`, {
    method: "POST",
    body: { ...body },
  });
export const getRunSummary = (id: string) => request<RunSummary | null>(`/chats/${id}/run-summary`);
export const getProjectRunSummaries = (id: string, ids: string[]) =>
  request<RunSummary[]>(`/projects/${id}/run-summaries?ids=${encodeURIComponent(ids.join(","))}`);
export type ThreadTimelineMessage = Msg & {
  origin: "chat" | "agent";
  agentDisplay?: TaskConversationItem;
  answeredByName?: string;
  agentEvent?: AgentEventEnvelope;
};
export const getThreadTimeline = (id: string, before?: string, limit?: number) =>
  request<{ root: Msg | null; items: ThreadTimelineMessage[]; nextCursor: string | null }>(
    `/chats/${id}/timeline?${new URLSearchParams({ ...(before ? { before } : {}), ...(limit ? { limit: String(limit) } : {}) })}`,
  );
export interface ChatQuestion {
  id: string;
  sessionId: string;
  allowFreeText: boolean;
  header: string;
  question: string;
  options: { id: string; label: string; description: string }[];
  multiSelect: boolean;
  n: number;
  of: number;
  answeredBy?: string | null;
}
export const getThreadQuestions = (id: string) => request<ChatQuestion[]>(`/chats/${id}/questions?status=pending`);
/** Event hints and slow HTTP reads may arrive out of order. */
export function acceptRunSummary(current: RunSummary | null, incoming: RunSummary): RunSummary {
  return current && current.taskId === incoming.taskId && current.rev >= incoming.rev ? current : incoming;
}
