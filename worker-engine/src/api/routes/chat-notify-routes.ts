import { recordUserAction } from "@/admin-profiles/record-user-action.ts";
import { type AuthContext, type AuthHandler, createAuthMiddleware } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import { withChatV1Flag } from "@/chat/chat-v1-route-gate.ts";
import { loadChatForPerson } from "@/chat/messages.ts";
import { chatVisibleToUserSql } from "@/projects/chat-access.ts";
import { chatPresenceKey } from "@/push/chat-presence.ts";
import { type ChatPushLevel, getChatPushLevel } from "@/push/chat-push-level.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import { isValidUUID } from "@/shared/validation.ts";
import type { ChatCoreDeps } from "./chat-core-routes.ts";

const levels = new Set(["all", "mentions", "off"]);
function level(value: unknown): ChatPushLevel {
  if (typeof value !== "string" || !levels.has(value)) throw new ValidationError("level must be all, mentions, or off");
  return value as ChatPushLevel;
}
export function createChatNotifyRouteEntries(deps: ChatCoreDeps): RouteEntry<AuthContext>[] {
  const { pool, redis } = deps;
  const { withAuth } = createAuthMiddleware(pool);
  const route = (
    id: string,
    method: RouteEntry["method"],
    path: string,
    run: (req: Request, ctx: AuthContext, params: Record<string, string>) => Promise<Response>,
  ): RouteEntry<AuthContext> => ({
    id,
    method,
    path,
    access: "auth",
    handler: (req, rc) => {
      const handler: AuthHandler = (r, ctx) => run(r, ctx, rc.params);
      return withErrorHandler(
        withAuth(
          withChatV1Flag(pool, handler, async (_req, ctx) =>
            rc.params.chatId ? (await loadChatForPerson(pool, ctx, rc.params.chatId)).teamId : ctx.teamId,
          ),
        ),
      )(req);
    },
  });
  const presenceKey = async (ctx: AuthContext, chatId: string) => {
    const chat = await loadChatForPerson(pool, ctx, chatId);
    return chatPresenceKey(ctx.userId, chat.kind === "thread" ? (chat.parentTaskId ?? chat.id) : chat.id);
  };
  return [
    route("chat.notifications.get", "GET", "/chats/:chatId/notifications", async (_req, ctx, p) => {
      const chat = await loadChatForPerson(pool, ctx, p.chatId!);
      const notify = await getChatPushLevel(pool, ctx.userId, chat.id);
      if (!notify) throw new NotFoundError("chat", "not_found");
      return jsonResponse({ level: notify.level, is_default: notify.is_default, default_level: notify.default_level });
    }),
    route("chat.notifications.put", "PUT", "/chats/:chatId/notifications", async (req, ctx, p) => {
      const chat = await loadChatForPerson(pool, ctx, p.chatId!);
      const body = await readJsonBody<{ level?: unknown }>(req);
      const next = level(body.level);
      const current = await getChatPushLevel(pool, ctx.userId, chat.id);
      if (!current) throw new NotFoundError("chat", "not_found");
      if (current.kind === "dm" && next === "mentions")
        throw new ValidationError("DM notifications support all or off");
      if (next === current.default_level)
        await pool.query("DELETE FROM chat_notification_prefs WHERE user_id=$1 AND chat_id=$2", [
          ctx.userId,
          current.root_id,
        ]);
      else
        await pool.query(
          `INSERT INTO chat_notification_prefs(user_id,chat_id,level) VALUES($1,$2,$3) ON CONFLICT(user_id,chat_id) DO UPDATE SET level=EXCLUDED.level,updated_at=NOW()`,
          [ctx.userId, current.root_id, next],
        );
      return jsonResponse({
        level: next,
        is_default: next === current.default_level,
        default_level: current.default_level,
      });
    }),
    route("me.chat-settings.get", "GET", "/me/settings", async (_req, ctx) => {
      const user = await pool.query<{ chat_push_default: ChatPushLevel }>(
        "SELECT chat_push_default FROM users WHERE id=$1",
        [ctx.userId],
      );
      const prefs = await pool.query(
        `SELECT t.id,t.title,t.kind,pref.level FROM chat_notification_prefs pref JOIN tasks t ON t.id=pref.chat_id WHERE pref.user_id=$1 AND t.archived_at IS NULL AND ${chatVisibleToUserSql("t", "$1")} ORDER BY pref.updated_at DESC,t.id LIMIT 200`,
        [ctx.userId],
      );
      return jsonResponse({ chat_push_default: user.rows[0]?.chat_push_default ?? "all", changed_chats: prefs.rows });
    }),
    route("me.chat-settings.patch", "PATCH", "/me/settings", async (req, ctx) => {
      const body = await readJsonBody<{ chat_push_default?: unknown }>(req);
      const next = level(body.chat_push_default);
      await pool.query("UPDATE users SET chat_push_default=$2 WHERE id=$1", [ctx.userId, next]);
      void recordUserAction(pool, ctx, "settings_changed");
      return jsonResponse({ chat_push_default: next });
    }),
    route("me.chat-settings.reset", "DELETE", "/me/settings/chat-notifications", async (_req, ctx) => {
      await pool.query("DELETE FROM chat_notification_prefs WHERE user_id=$1", [ctx.userId]);
      return jsonResponse({ ok: true });
    }),
    route("me.chat-presence", "POST", "/me/presence", async (req, ctx) => {
      const body = await readJsonBody<{ chat_id?: unknown }>(req);
      if (typeof body.chat_id !== "string" || !isValidUUID(body.chat_id))
        throw new ValidationError("chat_id must be a UUID");
      await redis.set(await presenceKey(ctx, body.chat_id), "1", "EX", 30);
      return jsonResponse({ ok: true });
    }),
    // The viewer stopped looking: drop the mark now so pushes resume instead of
    // staying muted until the 30 s expiry.
    route("me.chat-presence.clear", "DELETE", "/me/presence/:chatId", async (_req, ctx, p) => {
      if (!p.chatId || !isValidUUID(p.chatId)) throw new ValidationError("chatId must be a UUID");
      await redis.del(await presenceKey(ctx, p.chatId));
      return jsonResponse({ ok: true });
    }),
  ];
}
