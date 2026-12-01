import type Redis from "ioredis";
import { type AuthContext, type AuthHandler, createAuthMiddleware } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import { withChatV1Flag } from "@/chat/chat-v1-route-gate.ts";
import { getChatDetail } from "@/chat/detail.ts";
import { createDirectChat } from "@/chat/dm.ts";
import { listConnectableGroupProjects, setGroupProject } from "@/chat/group-project.ts";
import { createGroupChat, type MemberChangeEvent, renameGroupChat } from "@/chat/groups.ts";
import { addGroupMembers, removeGroupMember } from "@/chat/members.ts";
import { listMentionCandidates } from "@/chat/mention-candidates.ts";
import {
  deleteChatMessage,
  editChatMessage,
  listChatMessages,
  listChatPins,
  loadChatForPerson,
  sendChatMessage,
  setChatMessagePin,
} from "@/chat/messages.ts";
import { listChatPeople, listGroupPeople } from "@/chat/people.ts";
import { listChatSidebar } from "@/chat/sidebar-feed.ts";
import type { PgPool } from "@/db/pool.ts";
import { publishChatUserEvent, publishUserEvent, type UserEventBus } from "@/events/user-event-bus.ts";
import type { ChatAccessSeed } from "@/projects/chat-access.ts";
import type { ChatMessageNotify } from "@/push/chat-message-notifier.ts";
import { ValidationError } from "@/shared/errors.ts";
import { setChatPinned } from "@/tasks/chat-pins.ts";
import { parseTaskPinInput, TASK_PIN_MAX_BYTES } from "./task-pins.ts";
import { createUserEventsSseHandler } from "./user-events-sse.ts";

export interface ChatCoreDeps {
  pool: PgPool;
  redis: Redis;
  userEventBus?: UserEventBus;
  chatMessageNotifier?: ChatMessageNotify;
}
type Params = Record<string, string>;
function param(p: Params, key: string): string {
  const value = p[key];
  if (!value) throw new ValidationError(`Missing ${key}`);
  return value;
}
export function createChatCoreRouteEntries(deps: ChatCoreDeps): RouteEntry<AuthContext>[] {
  const { pool, redis } = deps;
  const { withAuth } = createAuthMiddleware(pool);
  const memberChange = async (event: MemberChangeEvent) => {
    await publishChatUserEvent(pool, redis, event.chat_id, { type: "chat_member", payload: event });
    if (event.op === "remove") await publishUserEvent(redis, event.user_id, { type: "badges_stale", payload: {} });
  };
  const hooks = { onMemberChange: memberChange };
  const publishActivity = async (chatId: string) => {
    const chat = await pool.query<{
      kind: "dm" | "group_chat" | "thread";
      parent_task_id: string | null;
      last_activity_at: Date;
    }>("SELECT kind,parent_task_id,last_activity_at FROM tasks WHERE id=$1", [chatId]);
    const row = chat.rows[0];
    if (row)
      return publishChatUserEvent(pool, redis, chatId, {
        type: "chat_activity",
        payload: {
          chat_id: chatId,
          kind: row.kind,
          last_activity_at: row.last_activity_at.toISOString(),
          ...(row.parent_task_id ? { parent_chat_id: row.parent_task_id } : {}),
        },
      });
  };

  const route = (
    id: string,
    method: RouteEntry["method"],
    path: string,
    run: (req: Request, ctx: AuthContext, params: Params, gatedChat?: ChatAccessSeed) => Promise<Response>,
  ): RouteEntry<AuthContext> => ({
    id,
    method,
    path,
    access: "auth",
    handler: (req, rc) => {
      // Set by the gate below, which withChatV1Flag awaits before it calls the handler.
      let gatedChat: ChatAccessSeed | undefined;
      const handler: AuthHandler = (r, ctx) => run(r, ctx, rc.params, gatedChat);
      return withErrorHandler(
        withAuth(
          withChatV1Flag(pool, handler, async (_r, ctx) => {
            // New DMs and groups belong to the creator's current team, the default gate team.
            if (rc.params.chatId) {
              gatedChat = await loadChatForPerson(pool, ctx, rc.params.chatId);
              return gatedChat.teamId;
            }
            return ctx.teamId;
          }),
        ),
      )(req);
    },
  });
  const entries = [
    route("chat.sidebar", "GET", "/sidebar/chats", async (_r, c) => jsonResponse(await listChatSidebar(pool, c))),
    route("chat.create", "POST", "/chats", async (r, c) => {
      const b = await readJsonBody<{
        kind: string;
        user_id: string;
        title: string;
        project_id?: string | null;
        member_ids: string[];
      }>(r);
      let result: { chat: { id: string }; created: boolean };
      if (b.kind === "dm") result = await createDirectChat(pool, c, b.user_id);
      else if (b.kind === "group_chat")
        result = await createGroupChat(
          pool,
          c,
          { title: b.title, projectId: b.project_id, memberIds: b.member_ids },
          hooks,
        );
      else throw new ValidationError("kind must be dm or group_chat");
      return jsonResponse({ chat: await getChatDetail(pool, c, result.chat.id) }, result.created ? 201 : 200);
    }),
    route("chat.detail", "GET", "/chats/:chatId(uuid)", async (_r, c, p, gatedChat) =>
      jsonResponse({ chat: await getChatDetail(pool, c, param(p, "chatId"), gatedChat) }),
    ),
    route("chat.rename", "PATCH", "/chats/:chatId(uuid)", async (r, c, p) => {
      const chatId = param(p, "chatId");
      await renameGroupChat(pool, c, chatId, (await readJsonBody<{ title?: unknown }>(r)).title);
      void Promise.resolve()
        .then(() => publishActivity(chatId))
        .catch(() => undefined);
      return jsonResponse({ chat: await getChatDetail(pool, c, chatId) });
    }),
    route("chat.members.list", "GET", "/chats/:chatId(uuid)/members", async (_r, c, p) => {
      const chat = await loadChatForPerson(pool, c, param(p, "chatId"));
      const members = await pool.query(
        `SELECT u.id,COALESCE(u.name,'Former member') AS name,u.avatar_url,u.job_title,m.role
         FROM task_members m JOIN users u ON u.id=m.user_id
         WHERE m.task_id=$1 AND m.left_at IS NULL ORDER BY m.joined_at,u.id`,
        [chat.kind === "thread" ? chat.parentTaskId : chat.id],
      );
      return jsonResponse({ members: members.rows });
    }),
    route("chat.members.add", "POST", "/chats/:chatId(uuid)/members", async (r, c, p) =>
      jsonResponse(
        await addGroupMembers(
          pool,
          c,
          param(p, "chatId"),
          (await readJsonBody<{ user_ids: string[] }>(r)).user_ids,
          hooks,
        ),
      ),
    ),
    route("chat.members.remove", "DELETE", "/chats/:chatId(uuid)/members/:userId(uuid)", async (_r, c, p) => {
      await removeGroupMember(pool, c, param(p, "chatId"), param(p, "userId"), hooks);
      return new Response(null, { status: 204 });
    }),
    route("chat.messages.list", "GET", "/chats/:chatId(uuid)/messages", async (r, c, p) => {
      const q = new URL(r.url).searchParams;
      return jsonResponse(
        await listChatMessages(pool, c, param(p, "chatId"), {
          before: q.get("before") ?? undefined,
          limit: q.has("limit") ? Number(q.get("limit")) : undefined,
        }),
      );
    }),
    route("chat.messages.send", "POST", "/chats/:chatId(uuid)/messages", async (r, c, p) => {
      const input = await readJsonBody<{
        id: string;
        body: string;
        mentioned_user_ids?: string[];
        attachments?: { file_id: string }[];
        reply_to_message_id?: string | null;
      }>(r);
      const result = await sendChatMessage(pool, c, param(p, "chatId"), input, {
        onMessage: async ({ chatId, message, mentionedUserIds, actorUserId }) => {
          const recipients = await publishActivity(chatId);
          await deps.chatMessageNotifier?.({
            chatId,
            messageId: message.id,
            authorUserId: actorUserId,
            mentionedUserIds,
            visibleMemberUserIds: recipients?.filter((row) => row.is_member).map((row) => row.user_id),
          });
        },
      });
      return jsonResponse({ message: result.message }, result.created ? 201 : 200);
    }),
    route("chat.messages.edit", "PATCH", "/chats/:chatId(uuid)/messages/:messageId(uuid)", async (r, c, p) => {
      const message = await editChatMessage(
        pool,
        c,
        param(p, "chatId"),
        param(p, "messageId"),
        (await readJsonBody<{ body: string }>(r)).body,
      );
      void Promise.resolve()
        .then(() => publishActivity(param(p, "chatId")))
        .catch(() => undefined);
      return jsonResponse({ message });
    }),
    route("chat.messages.delete", "DELETE", "/chats/:chatId(uuid)/messages/:messageId(uuid)", async (_r, c, p) => {
      await deleteChatMessage(pool, c, param(p, "chatId"), param(p, "messageId"));
      void Promise.resolve()
        .then(() => publishActivity(param(p, "chatId")))
        .catch(() => undefined);
      return new Response(null, { status: 204 });
    }),
    route("chat.pin", "PUT", "/chats/:chatId(uuid)/pin", async (r, c, p) => {
      const chatId = param(p, "chatId");
      // The same one-field boundary as the task star: pinned is the only key and a boolean.
      const body = parseTaskPinInput(await readJsonBody<unknown>(r, { maxBytes: TASK_PIN_MAX_BYTES }));
      // Pinning a chat changes only the caller's own list, so being able to read it is enough.
      await loadChatForPerson(pool, c, chatId);
      await setChatPinned(pool, { userId: c.userId, taskId: chatId, pinned: body.pinned });
      return jsonResponse({ pinned: body.pinned });
    }),
    route("chat.pins.list", "GET", "/chats/:chatId(uuid)/pins", async (_r, c, p) =>
      jsonResponse(await listChatPins(pool, c, param(p, "chatId"))),
    ),
    ...(["PUT", "DELETE"] as const).map((method) =>
      route(
        method === "PUT" ? "chat.messages.pin" : "chat.messages.unpin",
        method,
        "/chats/:chatId(uuid)/messages/:messageId(uuid)/pin",
        async (_r, c, p) => {
          const message = await setChatMessagePin(pool, c, param(p, "chatId"), param(p, "messageId"), method === "PUT");
          void Promise.resolve()
            .then(() => publishActivity(param(p, "chatId")))
            .catch(() => undefined);
          return jsonResponse({ message });
        },
      ),
    ),
    route("chat.people", "GET", "/chats/people", async (_r, c) => jsonResponse(await listChatPeople(pool, c))),
    route("chat.group.people", "GET", "/chats/:chatId(uuid)/people", async (_r, c, p) =>
      jsonResponse(await listGroupPeople(pool, c, await loadChatForPerson(pool, c, param(p, "chatId")))),
    ),
    route("chat.projects", "GET", "/chats/:chatId(uuid)/projects", async (_r, c, p) =>
      jsonResponse({
        projects: await listConnectableGroupProjects(pool, c, await loadChatForPerson(pool, c, param(p, "chatId"))),
      }),
    ),
    route("chat.project", "PUT", "/chats/:chatId(uuid)/project", async (r, c, p) => {
      const chatId = param(p, "chatId");
      const body = await readJsonBody<{ project_id?: unknown }>(r);
      // A disconnect is an explicit null; a body without the key is a malformed request.
      if (!body || typeof body !== "object" || !("project_id" in body))
        throw new ValidationError("project_id is required (a project UUID, or null to disconnect)");
      const change = await setGroupProject(pool, c, chatId, body.project_id);
      if (change.changed)
        void Promise.resolve()
          .then(() => publishActivity(chatId))
          .catch(() => undefined);
      return jsonResponse({ chat: await getChatDetail(pool, c, chatId) });
    }),
    route("chat.mentions", "GET", "/chats/:chatId(uuid)/mention-candidates", async (r, c, p) =>
      jsonResponse(
        await listMentionCandidates(pool, c, param(p, "chatId"), new URL(r.url).searchParams.get("q") ?? ""),
      ),
    ),
  ];
  if (deps.userEventBus)
    entries.push({
      id: "chat.events",
      method: "GET",
      path: "/me/events",
      access: "auth",
      handler: withErrorHandler(withAuth(createUserEventsSseHandler(pool, deps.userEventBus))),
    });
  return entries;
}
