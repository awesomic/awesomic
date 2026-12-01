import type Redis from "ioredis";
import { type VisibleChatRecipient, visibleChatRecipients } from "@/chat/visible-recipients.ts";
import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";
import type { ChatActivityEvent, ChatMemberEvent, WorkItemChangedEvent } from "@/shared/types/chat-v1.ts";
import { isValidUUID } from "@/shared/validation.ts";

const log = createLogger("user-event-bus");
export type UserEvent =
  | { type: "work_item_changed"; payload: WorkItemChangedEvent }
  | { type: "chat_activity"; payload: ChatActivityEvent }
  | { type: "chat_member"; payload: ChatMemberEvent }
  /** Someone read a people chat: open copies refresh their "Seen" line. */
  | { type: "chat_seen"; payload: { chat_id: string } }
  | { type: "badges_stale"; payload: Record<string, never> };
export type UserEventEnvelope = UserEvent & { ts: string };
export type UserEventCallback = (event: UserEventEnvelope) => void;
export interface UserEventBus {
  publish(userId: string, event: UserEvent): Promise<void>;
  subscribe(userId: string, callback: UserEventCallback): Promise<void>;
  unsubscribe(userId: string, callback: UserEventCallback): Promise<void>;
  shutdown(): Promise<void>;
}
function isUUID(value: unknown): value is string {
  return typeof value === "string" && isValidUUID(value);
}
function channel(userId: string): string {
  if (!isValidUUID(userId)) throw new Error("Invalid user event recipient");
  return `user:${userId}:events`;
}
/** Only explicit hint fields cross Redis; bodies, names and arbitrary keys never do. */
export function sanitizeUserEvent(value: unknown): UserEvent | null {
  if (!value || typeof value !== "object") return null;
  const event = value as { type?: unknown; payload?: Record<string, unknown> };
  if (event.type === "badges_stale") return { type: "badges_stale", payload: {} };
  const p = event.payload;
  if (
    event.type === "work_item_changed" &&
    p &&
    isUUID(p.work_item_id) &&
    ["created", "updated", "deleted"].includes(String(p.operation))
  )
    return {
      type: "work_item_changed",
      payload: { work_item_id: p.work_item_id, operation: p.operation as WorkItemChangedEvent["operation"] },
    };
  if (!p || !isUUID(p.chat_id)) return null;
  if (event.type === "chat_seen") return { type: "chat_seen", payload: { chat_id: p.chat_id } };
  if (event.type === "chat_member" && isUUID(p.user_id) && (p.op === "add" || p.op === "remove"))
    return { type: "chat_member", payload: { chat_id: p.chat_id, user_id: p.user_id, op: p.op } };
  if (
    event.type === "chat_activity" &&
    ["agent", "dm", "group_chat", "thread"].includes(String(p.kind)) &&
    typeof p.last_activity_at === "string" &&
    Number.isFinite(Date.parse(p.last_activity_at))
  ) {
    if (p.parent_chat_id !== undefined && !isUUID(p.parent_chat_id)) return null;
    return {
      type: "chat_activity",
      payload: {
        chat_id: p.chat_id,
        kind: p.kind as ChatActivityEvent["kind"],
        last_activity_at: p.last_activity_at,
        ...(p.parent_chat_id ? { parent_chat_id: p.parent_chat_id as string } : {}),
      },
    };
  }
  return null;
}
export async function publishUserEvent(redis: Pick<Redis, "publish">, userId: string, event: UserEvent): Promise<void> {
  const hint = sanitizeUserEvent(event);
  if (!hint) throw new Error("Invalid user event hint");
  await redis.publish(channel(userId), JSON.stringify({ ...hint, ts: new Date().toISOString() }));
}
export function createUserEventBus(pub: Redis, sub: Redis): UserEventBus {
  type Subscription = { callbacks: Set<UserEventCallback>; ready: Promise<unknown> };
  const subscriptions = new Map<string, Subscription>();
  const receive = (key: string, message: string) => {
    const userId = /^user:([^:]+):events$/.exec(key)?.[1];
    const callbacks = userId ? subscriptions.get(userId)?.callbacks : undefined;
    if (!callbacks) return;
    try {
      const parsed = JSON.parse(message),
        hint = sanitizeUserEvent(parsed);
      if (!hint || typeof parsed.ts !== "string") return;
      for (const cb of [...callbacks])
        try {
          cb({ ...hint, ts: parsed.ts });
        } catch (error) {
          log.warn("user event listener failed", { error: String(error) });
        }
    } catch {
      log.warn("invalid user event envelope");
    }
  };
  sub.on("message", receive);
  return {
    publish: (id, event) => publishUserEvent(pub, id, event),
    async subscribe(id, callback) {
      const key = channel(id);
      let entry = subscriptions.get(id);
      if (!entry) {
        entry = { callbacks: new Set(), ready: Promise.resolve() };
        subscriptions.set(id, entry);
        entry.ready = sub.subscribe(key).catch((error) => {
          if (subscriptions.get(id) === entry) subscriptions.delete(id);
          throw error;
        });
      }
      entry.callbacks.add(callback);
      try {
        await entry.ready;
      } catch (error) {
        entry.callbacks.delete(callback);
        throw error;
      }
    },
    async unsubscribe(id, callback) {
      const entry = subscriptions.get(id);
      if (!entry) return;
      entry.callbacks.delete(callback);
      if (entry.callbacks.size) return;
      subscriptions.delete(id);
      await entry.ready;
      await sub.unsubscribe(channel(id));
    },
    async shutdown() {
      const entries = [...subscriptions.entries()];
      subscriptions.clear();
      sub.off("message", receive);
      await Promise.all(
        entries.map(async ([id, entry]) => {
          try {
            await entry.ready;
            await sub.unsubscribe(channel(id));
          } catch (error) {
            log.warn("user event shutdown failed", { error: String(error) });
          }
        }),
      );
    },
  };
}
/** Call only after COMMIT. Every recipient is checked through the canonical SQL visibility twin. */
export async function publishChatUserEvent(
  pool: Pick<PgPool, "query">,
  redis: Pick<Redis, "publish">,
  chatId: string,
  event: UserEvent,
): Promise<VisibleChatRecipient[]> {
  const recipients = await visibleChatRecipients(
    pool,
    chatId,
    event.type === "chat_activity" ? event.payload.kind : undefined,
  );
  await Promise.all(
    recipients.map(async ({ user_id }) => {
      await publishUserEvent(redis, user_id, event);
      if (event.type !== "badges_stale") await publishUserEvent(redis, user_id, { type: "badges_stale", payload: {} });
    }),
  );
  return recipients;
}
/** A read receipt on a people chat: every member's open copy refreshes its "Seen" line. No badge change for them. */
export async function publishChatSeen(
  pool: Pick<PgPool, "query">,
  redis: Pick<Redis, "publish">,
  chatId: string,
): Promise<void> {
  const recipients = await visibleChatRecipients(pool, chatId);
  await Promise.all(
    recipients.map(({ user_id }) =>
      publishUserEvent(redis, user_id, { type: "chat_seen", payload: { chat_id: chatId } }),
    ),
  );
}
/** A departed person gets only a badge invalidation; identifiers go to still-visible peers. */
export function createChatRemovalNotifier(pool: PgPool, redis: Redis) {
  return async (event: ChatMemberEvent & { op: "remove" }): Promise<void> => {
    await publishChatUserEvent(pool, redis, event.chat_id, { type: "chat_member", payload: event });
    await publishUserEvent(redis, event.user_id, { type: "badges_stale", payload: {} });
  };
}
