import type { WorkItem, WorkItemChatLink } from "./chat-v1-types";
import { request } from "./client";
export type WorkItemAssignee = {
  kind: WorkItem["assigneeKind"];
  userId?: string;
  preferredTalentId?: string;
  provider?: WorkItem["agentProvider"];
};
export type WorkItemDetail = {
  workItem: WorkItem;
  chats: (WorkItemChatLink & { title: string; kind: string; lastActivityAt: string })[];
  hiddenChats: { count: number };
  eventsPage: {
    events: { id: string; type: string; actorUserId: string | null; versionAfter: number; createdAt: string }[];
    nextCursor: string | null;
  };
};
export type WorkItemPatch = {
  version: number;
  title?: string;
  description?: string | null;
  stage?: WorkItem["stage"];
  assignee?: WorkItemAssignee;
  archived?: boolean;
  doneCriteria?: unknown[];
};
export const workItemsApi = {
  create: (body: {
    projectId: string;
    title?: string;
    description?: string | null;
    chatId?: string;
    assignee?: WorkItemAssignee;
    start?: boolean;
  }) =>
    request<{ workItem: WorkItem; primaryChatId: string; created: boolean }>("/work-items", {
      method: "POST",
      body: { ...body },
    }),
  get: (id: string) => request<WorkItemDetail>(`/work-items/${id}`),
  patch: (id: string, body: WorkItemPatch) =>
    request<{ workItem: WorkItem }>(`/work-items/${id}`, { method: "PATCH", body: { ...body } }),
  start: (id: string, body: { assignee?: WorkItemAssignee; addToProject?: boolean } = {}) =>
    request<{ chatId: string; sessionId: string | null; queued: boolean; turnId?: string }>(`/work-items/${id}/start`, {
      method: "POST",
      body: { ...body },
    }),
  link: (id: string, chatId: string) =>
    request<{ link: WorkItemChatLink }>(`/work-items/${id}/chats`, {
      method: "POST",
      body: { chatId, role: "related" },
    }),
  unlink: (id: string, linkId: string) => request<void>(`/work-items/${id}/chats/${linkId}`, { method: "DELETE" }),
  forChat: (chatId: string) =>
    request<{ id: string; title: string; stage: WorkItem["stage"] } | null>(`/chats/${chatId}/task`),
};
