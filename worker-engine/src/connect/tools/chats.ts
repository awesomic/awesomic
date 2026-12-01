import { type GetChatInput, GetChatInputSchema, type ListChatsInput, ListChatsInputSchema } from "../contracts.ts";
import type { ChatsService } from "../services/chats.ts";
import { type RegisteredReadTool, typedToolRun } from "./index.ts";
import { READ_TOOL_ANNOTATIONS } from "./projects.ts";

export function chatReadTools(service: Pick<ChatsService, "listChats" | "getChat">): RegisteredReadTool[] {
  return [
    {
      name: "list_chats",
      requiredScope: "read",
      title: "Awesomic: List chats",
      description:
        "Awesomic Studio: Lists the newest chats in one project, or across all projects when project_id is omitted. Use get_chat to read messages. Read-only. To change files, use send_chat_message.",
      annotations: READ_TOOL_ANNOTATIONS,
      inputSchema: ListChatsInputSchema,
      run: typedToolRun(ListChatsInputSchema, (principal, input: ListChatsInput) =>
        service.listChats(principal, input),
      ),
    },
    {
      name: "get_chat",
      requiredScope: "read",
      title: "Awesomic: Get a chat",
      description:
        "Awesomic Studio: Returns chat details and the latest messages oldest-to-newest within the requested window; use next_cursor for earlier messages. Read-only. To change files, use send_chat_message.",
      annotations: READ_TOOL_ANNOTATIONS,
      inputSchema: GetChatInputSchema,
      run: typedToolRun(GetChatInputSchema, (principal, input: GetChatInput) => service.getChat(principal, input)),
    },
  ];
}
