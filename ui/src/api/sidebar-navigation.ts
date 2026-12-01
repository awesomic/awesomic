import * as v from "valibot";
import { chatMentionsToPlainText } from "../lib/chat-mentions";
import { AgentProviderSchema, AgentSessionStatusSchema } from "./agent-session";
import { request } from "./client";
import { ChatParticipantSchema, TaskPersonSchema } from "./schemas";

const SidebarUuidSchema = v.pipe(v.string(), v.uuid());
export const SIDEBAR_NAVIGATION_CANDIDATE_LIMIT = 20;
export const SIDEBAR_NAVIGATION_SEARCH_LIMIT = 20;
/** Chat titles and search labels are row text: mention tokens read as plain `@name`. */
const SidebarRowTextSchema = v.pipe(v.string(), v.transform(chatMentionsToPlainText));

export type ChatParticipant = v.InferOutput<typeof ChatParticipantSchema>;

export const SidebarNavigationChatSchema = v.strictObject({
  id: SidebarUuidSchema,
  projectId: SidebarUuidSchema,
  title: v.nullable(SidebarRowTextSchema),
  status: v.string(),
  activityAt: v.string(),
  // Optional only so a sidebar cache persisted by an older build still parses;
  // the server always sends it.
  contentAt: v.optional(v.nullable(v.string())),
  provider: v.nullable(AgentProviderSchema),
  sessionStatus: v.nullable(AgentSessionStatusSchema),
  participants: v.optional(v.array(ChatParticipantSchema), []),
  // Set on a task a person assigned; the row shows the other person instead of the agent.
  // Optional so an older worker and a persisted sidebar cache still parse.
  assignedTo: v.optional(v.nullable(SidebarUuidSchema)),
  assignee: v.optional(v.nullable(TaskPersonSchema), null),
  createdByUser: v.optional(v.nullable(TaskPersonSchema), null),
});

export type SidebarNavigationChat = v.InferOutput<typeof SidebarNavigationChatSchema>;

export const SidebarNavigationProjectSchema = v.strictObject({
  id: SidebarUuidSchema,
  name: v.string(),
  isFavorite: v.boolean(),
  canRename: v.boolean(),
  // A Marketplace talent's client project: the client's team name. Optional for an older worker.
  clientName: v.optional(v.nullable(v.string()), null),
  activityAt: v.string(),
  hasRunningActivity: v.boolean(),
  chats: v.optional(v.array(SidebarNavigationChatSchema), []),
  chatsNextCursor: v.optional(v.nullable(v.string()), null),
  chatsHasMore: v.optional(v.boolean(), false),
});

export type SidebarNavigationProject = v.InferOutput<typeof SidebarNavigationProjectSchema>;

export const SidebarNavigationPageSchema = v.strictObject({
  projects: v.array(SidebarNavigationProjectSchema),
  activeProjectId: v.nullable(SidebarUuidSchema),
  nextCursor: v.nullable(v.string()),
  hasMore: v.boolean(),
});

export type SidebarNavigationPage = v.InferOutput<typeof SidebarNavigationPageSchema>;

export const SidebarNavigationSearchMatchSchema = v.strictObject({
  kind: v.picklist(["project", "chat"]),
  id: SidebarUuidSchema,
  projectId: SidebarUuidSchema,
  label: SidebarRowTextSchema,
  activityAt: v.string(),
});

export type SidebarNavigationSearchMatch = v.InferOutput<typeof SidebarNavigationSearchMatchSchema>;

export const SidebarNavigationSearchPageSchema = v.strictObject({
  matches: v.array(SidebarNavigationSearchMatchSchema),
  nextCursor: v.nullable(v.string()),
  hasMore: v.boolean(),
});

export type SidebarNavigationSearchPage = v.InferOutput<typeof SidebarNavigationSearchPageSchema>;

export const SidebarNavigationChatsPageSchema = v.strictObject({
  projectId: SidebarUuidSchema,
  chats: v.array(SidebarNavigationChatSchema),
  nextCursor: v.nullable(v.string()),
  hasMore: v.boolean(),
});

export type SidebarNavigationChatsPage = v.InferOutput<typeof SidebarNavigationChatsPageSchema>;

export interface ListSidebarNavigationParams {
  expandedProjectIds?: readonly string[];
  activeProjectId?: string | null;
  activeTaskId?: string | null;
  cursor?: string | null;
  signal?: AbortSignal;
}

function setOptional(params: URLSearchParams, key: string, value: string | null | undefined): void {
  if (value) params.set(key, value);
}

export async function listSidebarNavigation({
  expandedProjectIds = [],
  activeProjectId,
  activeTaskId,
  cursor,
  signal,
}: ListSidebarNavigationParams = {}): Promise<SidebarNavigationPage> {
  const params = new URLSearchParams();
  if (expandedProjectIds.length > 0) params.set("expanded_project_ids", [...expandedProjectIds].join(","));
  setOptional(params, "active_project_id", activeProjectId);
  setOptional(params, "active_task_id", activeTaskId);
  setOptional(params, "cursor", cursor);
  const query = params.size > 0 ? `?${params.toString()}` : "";
  return request<SidebarNavigationPage>(`/sidebar-navigation${query}`, {
    schema: SidebarNavigationPageSchema,
    ...(signal ? { signal } : {}),
  });
}

export async function searchSidebarNavigation({
  query,
  cursor,
  signal,
}: {
  query: string;
  cursor?: string | null;
  signal?: AbortSignal;
}): Promise<SidebarNavigationSearchPage> {
  const params = new URLSearchParams({ q: query });
  setOptional(params, "cursor", cursor);
  return request<SidebarNavigationSearchPage>(`/sidebar-navigation/search?${params.toString()}`, {
    schema: SidebarNavigationSearchPageSchema,
    ...(signal ? { signal } : {}),
  });
}

export async function listSidebarProjectChats({
  projectId,
  cursor,
  activeTaskId,
  signal,
}: {
  projectId: string;
  cursor?: string | null;
  activeTaskId?: string | null;
  signal?: AbortSignal;
}): Promise<SidebarNavigationChatsPage> {
  const params = new URLSearchParams();
  setOptional(params, "cursor", cursor);
  setOptional(params, "active_task_id", activeTaskId);
  const query = params.size > 0 ? `?${params.toString()}` : "";
  return request<SidebarNavigationChatsPage>(
    `/sidebar-navigation/projects/${encodeURIComponent(projectId)}/chats${query}`,
    {
      schema: SidebarNavigationChatsPageSchema,
      ...(signal ? { signal } : {}),
    },
  );
}
