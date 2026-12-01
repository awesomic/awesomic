import type { ChatDetail, InboxRow, MentionCandidate, Msg, NeedsYouByZone, Row } from "./chat-v1-types";
import { request } from "./client";
export const createDm = (userId: string) =>
  request<{ chat: ChatDetail }>("/chats", { method: "POST", body: { kind: "dm", userId } });
/** A group belongs to the creator's team; its project is connected later, when an agent is called. */
export const createGroup = (input: { title: string; memberIds: string[]; projectId?: string | null }) =>
  request<{ chat: ChatDetail }>("/chats", {
    method: "POST",
    body: {
      kind: "group_chat",
      title: input.title,
      member_ids: input.memberIds,
      ...(input.projectId ? { project_id: input.projectId } : {}),
    },
  });
export const listChats = () => request<{ agents: Row[]; groups: Row[]; direct: Row[] }>("/sidebar/chats");
export const getChat = (id: string) => request<{ chat: ChatDetail }>(`/chats/${id}`);
export const getChatMessages = (id: string, before?: string, limit?: number) =>
  request<{ messages: Msg[]; nextCursor: string | null }>(
    `/chats/${id}/messages?${new URLSearchParams({ ...(before ? { before } : {}), ...(limit ? { limit: String(limit) } : {}) })}`,
  );
export type SendChatMessageInput = {
  id: string;
  body: string;
  mentionedUserIds?: string[];
  /** Group chats only: active files of the group's project. */
  attachments?: { fileId: string }[];
  /** An earlier message of the same chat this one answers. */
  replyToMessageId?: string;
};
export const sendChatMessage = (id: string, input: SendChatMessageInput) =>
  request<{ message: Msg }>(`/chats/${id}/messages`, { method: "POST", body: input });
export const getMentionCandidates = (id: string, q: string) =>
  request<MentionCandidate[]>(`/chats/${id}/mention-candidates?q=${encodeURIComponent(q)}`);
export const getInbox = (cursor?: string) =>
  request<{ needsYou: number; byZone: NeedsYouByZone; rows: InboxRow[]; nextCursor: string | null }>(
    `/inbox${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
  );

export const editChatMessage = (chatId: string, messageId: string, body: string) =>
  request<{ message: Msg }>(`/chats/${chatId}/messages/${messageId}`, { method: "PATCH", body: { body } });
export const deleteChatMessage = (chatId: string, messageId: string) =>
  request<void>(`/chats/${chatId}/messages/${messageId}`, { method: "DELETE" });
/** The chat's pinned messages, newest pin first; `complete` is false when more are pinned than it lists (absent from the previous release's worker). */
export const getChatPins = (chatId: string) =>
  request<{ messages: Msg[]; complete?: boolean }>(`/chats/${chatId}/pins`);
/** Any member who can send may pin or unpin; the answer is the message with its new pin state. */
export const setChatMessagePin = (chatId: string, messageId: string, pinned: boolean) =>
  request<{ message: Msg }>(`/chats/${chatId}/messages/${messageId}/pin`, { method: pinned ? "PUT" : "DELETE" });

/** Pins or unpins a people chat for the signed-in person only (agent chats use `setTaskPinned`). */
export const setChatPinned = (chatId: string, pinned: boolean) =>
  request<{ pinned: boolean }>(`/chats/${chatId}/pin`, { method: "PUT", body: { pinned } });

export type ChatPerson = {
  id: string;
  name: string | null;
  /** The address books carry it unless the reader's team scope hides teammates' work; member rosters omit it. */
  email?: string | null;
  avatarUrl: string | null;
  jobTitle: string | null;
  isTalent: boolean;
};
/** Everyone else in the viewer's current team: who a new chat or a group can include. */
export const listChatPeople = () => request<ChatPerson[]>("/chats/people");
/** Everyone else in the group's own team, which may differ from the viewer's current team. */
export const listGroupPeople = (chatId: string) => request<ChatPerson[]>(`/chats/${chatId}/people`);
/** The projects in the group's own team that the viewer can connect to it. */
export const listChatProjects = (id: string) =>
  request<{ projects: { id: string; name: string }[] }>(`/chats/${id}/projects`);
/** Connect, change or (with null) disconnect the project a group's agents work in. */
export const setChatProject = (id: string, projectId: string | null) =>
  request<{ chat: ChatDetail }>(`/chats/${id}/project`, { method: "PUT", body: { projectId } });
export const addChatMembers = (id: string, userIds: string[]) =>
  request<{ added: string[]; alreadyMember: string[]; notInTeam: string[] }>(`/chats/${id}/members`, {
    method: "POST",
    body: { userIds },
  });
export const removeChatMember = (id: string, userId: string) =>
  request(`/chats/${id}/members/${userId}`, { method: "DELETE" });

export const getChatMembers = (id: string) =>
  request<{ members: (ChatPerson & { role: "owner" | "member" })[] }>(`/chats/${id}/members`);
/** Group chats only; any member may rename it. */
export const renameChat = (id: string, title: string) =>
  request<{ chat: ChatDetail }>(`/chats/${id}`, { method: "PATCH", body: { title } });
