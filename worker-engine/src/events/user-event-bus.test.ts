import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type Redis from "ioredis";
import { createUserEventBus, publishUserEvent, sanitizeUserEvent } from "./user-event-bus.ts";

const me = randomUUID(),
  other = randomUUID(),
  chat = randomUUID();
const activity = {
  type: "chat_activity",
  payload: { chat_id: chat, kind: "group_chat", last_activity_at: new Date().toISOString() },
} as const;
function fakeRedis() {
  const emitter = new EventEmitter();
  const channels = new Set<string>();
  let subscribes = 0,
    unsubscribes = 0;
  const redis = Object.assign(emitter, {
    async subscribe(key: string) {
      subscribes++;
      channels.add(key);
      return 1;
    },
    async unsubscribe(key: string) {
      unsubscribes++;
      channels.delete(key);
      return 0;
    },
    async publish(key: string, message: string) {
      if (channels.has(key)) emitter.emit("message", key, message);
      return 1;
    },
  });
  return { redis: redis as unknown as Redis, counts: () => ({ subscribes, unsubscribes }) };
}
test("wire payload contains only named hints, never message bodies", () => {
  expect(
    sanitizeUserEvent({ ...activity, payload: { ...activity.payload, body: "private", name: "private" } }),
  ).toEqual(activity);
  expect(sanitizeUserEvent({ type: "badges_stale", payload: { body: "private" } })).toEqual({
    type: "badges_stale",
    payload: {},
  });
  expect(sanitizeUserEvent({ type: "message", payload: { body: "private" } })).toBeNull();
  expect(sanitizeUserEvent({ ...activity, payload: { ...activity.payload, chat_id: "invalid" } })).toBeNull();
});
test("user channels isolate recipients and share one Redis subscription per user", async () => {
  const { redis, counts } = fakeRedis();
  const bus = createUserEventBus(redis, redis);
  const received: unknown[] = [];
  const first = (event: unknown) => received.push(event);
  const second = () => {};
  await Promise.all([bus.subscribe(me, first), bus.subscribe(me, second)]);
  expect(counts().subscribes).toBe(1);
  await bus.publish(other, activity);
  expect(received).toHaveLength(0);
  await bus.publish(me, activity);
  expect(received).toHaveLength(1);
  await bus.unsubscribe(me, first);
  expect(counts().unsubscribes).toBe(0);
  await bus.unsubscribe(me, second);
  expect(counts().unsubscribes).toBe(1);
  await bus.shutdown();
});
test("subscription failure rejects all pending subscribers and permits retry", async () => {
  const { redis } = fakeRedis();
  const normal = redis.subscribe.bind(redis);
  let fail = true;
  redis.subscribe = (async (key: string) => {
    if (fail) throw new Error("offline");
    return normal(key);
  }) as typeof redis.subscribe;
  const bus = createUserEventBus(redis, redis);
  const results = await Promise.allSettled([bus.subscribe(me, () => {}), bus.subscribe(me, () => {})]);
  expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
  fail = false;
  await bus.subscribe(me, () => {});
  await bus.shutdown();
});
test("publisher rejects malformed hint and recipient before publishing", async () => {
  const { redis } = fakeRedis();
  await expect(publishUserEvent(redis, "bad", activity)).rejects.toThrow();
  await expect(publishUserEvent(redis, me, { type: "unknown" } as never)).rejects.toThrow();
});

test("a seen hint carries only the chat id", () => {
  const chat = crypto.randomUUID();
  expect(sanitizeUserEvent({ type: "chat_seen", payload: { chat_id: chat, user_id: chat, body: "x" } })).toEqual({
    type: "chat_seen",
    payload: { chat_id: chat },
  });
  expect(sanitizeUserEvent({ type: "chat_seen", payload: { chat_id: "nope" } })).toBeNull();
});
