import { request } from "./client";
export type ChatPushLevel = "all" | "mentions" | "off";
export type ChatNotify = { level: ChatPushLevel; isDefault: boolean; defaultLevel: ChatPushLevel };
export type ChatNotifySettings = {
  chatPushDefault: ChatPushLevel;
  changedChats: { id: string; title: string; kind: string; level: ChatPushLevel }[];
};
export const chatNotificationsApi = {
  get: (id: string) => request<ChatNotify>(`/chats/${id}/notifications`),
  set: (id: string, level: ChatPushLevel) =>
    request<ChatNotify>(`/chats/${id}/notifications`, { method: "PUT", body: { level } }),
  settings: () => request<ChatNotifySettings>("/me/settings"),
  setDefault: (chatPushDefault: ChatPushLevel) =>
    request<{ chatPushDefault: ChatPushLevel }>("/me/settings", { method: "PATCH", body: { chatPushDefault } }),
  reset: () => request<{ ok: boolean }>("/me/settings/chat-notifications", { method: "DELETE" }),
  presence: (chatId: string) => request<{ ok: boolean }>("/me/presence", { method: "POST", body: { chatId } }),
  // keepalive: a withdraw sent as the tab hides or closes must still go out.
  clearPresence: (chatId: string) =>
    request<{ ok: boolean }>(`/me/presence/${chatId}`, { method: "DELETE", keepalive: true }),
};
