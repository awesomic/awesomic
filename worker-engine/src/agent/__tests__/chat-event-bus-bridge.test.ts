/**
 * chat-event-bus.ts — cross-process bridge over real Redis. Two buses on the
 * same Redis stand in for the old and new worker during a release overlap.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import Redis from "ioredis";
import type { AgentEventEnvelope } from "../../shared/types/events.ts";
import {
  CHAT_EVENTS_CHANNEL_PREFIX,
  type ChatSideEvent,
  createChatEventBus,
  parseRemoteChatMessage,
} from "../chat-event-bus.ts";

const REDIS_URL = process.env.REDIS_URL;

function client(): Redis {
  const redis = new Redis(REDIS_URL ?? "redis://localhost:6379", {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    connectTimeout: 3_000,
  });
  redis.on("error", () => undefined);
  return redis;
}

async function canReachRedis(): Promise<boolean> {
  if (!REDIS_URL) return false;
  const probe = client();
  try {
    await probe.connect();
    await probe.ping();
    return true;
  } catch {
    return false;
  } finally {
    probe.disconnect();
  }
}

const REDIS_AVAILABLE = await canReachRedis();
const opened: Redis[] = [];

async function redisPair(): Promise<{ pub: Redis; sub: Redis }> {
  const pub = client();
  const sub = client();
  await pub.connect();
  await sub.connect();
  opened.push(pub, sub);
  return { pub, sub };
}

function envelope(sessionId: string, seq: number): AgentEventEnvelope {
  return {
    id: randomUUID(),
    session_id: sessionId,
    seq,
    role: "assistant",
    message_type: "message",
    content: { type: "message", role: "assistant", text: `hello ${seq}` },
    parent_id: null,
    subagent_id: null,
    created_at: new Date("2026-10-14T12:00:00.000Z"),
  };
}

const settle = () => Bun.sleep(150);

async function channelSubscribers(pub: Redis, sessionId: string): Promise<number> {
  const [, count] = (await pub.pubsub("NUMSUB", CHAT_EVENTS_CHANNEL_PREFIX + sessionId)) as [string, number];
  return Number(count);
}

afterAll(() => {
  for (const r of opened) r.disconnect();
});

describe.skipIf(!REDIS_AVAILABLE)("chat event bus Redis bridge", () => {
  test("a turn on worker X reaches an SSE subscriber on worker Y with identical shapes", async () => {
    const x = createChatEventBus(await redisPair());
    const yRedis = await redisPair();
    const y = createChatEventBus(yRedis);
    const sessionId = randomUUID();
    const xEvents: AgentEventEnvelope[] = [];
    const yEvents: AgentEventEnvelope[] = [];
    const ySide: ChatSideEvent[] = [];
    x.subscribe(sessionId, (e) => xEvents.push(e));
    y.subscribe(sessionId, (e) => yEvents.push(e));
    y.subscribeSide(sessionId, (e) => ySide.push(e));
    await settle();

    const sent = envelope(sessionId, 1);
    x.publish(sent);
    x.publishSide(sessionId, { type: "text_delta", payload: { text: "hel" } });
    await settle();

    expect(yEvents).toEqual([sent]);
    expect(yEvents[0]?.created_at).toBeInstanceOf(Date);
    expect(ySide).toEqual([{ type: "text_delta", payload: { text: "hel" } }]);
    // The publisher's own subscriber gets exactly one copy (local, no echo).
    expect(xEvents).toEqual([sent]);
    x.shutdown();
    y.shutdown();
  });

  test("whenSubscribed resolves only once an event from the other worker can arrive", async () => {
    const x = createChatEventBus(await redisPair());
    const yRedis = await redisPair();
    const y = createChatEventBus(yRedis);
    const sessionId = randomUUID();
    const yEvents: AgentEventEnvelope[] = [];
    y.subscribe(sessionId, (e) => yEvents.push(e));

    // No settle: the SSE handler replays history right after this resolves.
    await y.whenSubscribed?.(sessionId);
    expect(await channelSubscribers(yRedis.pub, sessionId)).toBe(1);
    const sent = envelope(sessionId, 1);
    x.publish(sent);
    await settle();

    expect(yEvents).toEqual([sent]);
    // A second viewer of the same chat shares the subscription; no subscribe at all resolves too.
    y.subscribe(sessionId, () => undefined);
    await y.whenSubscribed?.(sessionId);
    await y.whenSubscribed?.(randomUUID());
    x.shutdown();
    y.shutdown();
  });

  test("the last unsubscribe on Y stops delivery and releases the channel", async () => {
    const x = createChatEventBus(await redisPair());
    const yRedis = await redisPair();
    const y = createChatEventBus(yRedis);
    const sessionId = randomUUID();
    const yEvents: AgentEventEnvelope[] = [];
    const ySide: ChatSideEvent[] = [];
    const offEvents = y.subscribe(sessionId, (e) => yEvents.push(e));
    const offSide = y.subscribeSide(sessionId, (e) => ySide.push(e));
    await settle();
    expect(await channelSubscribers(yRedis.pub, sessionId)).toBe(1);

    offEvents();
    await settle();
    expect(await channelSubscribers(yRedis.pub, sessionId)).toBe(1);
    offSide();
    await settle();
    expect(await channelSubscribers(yRedis.pub, sessionId)).toBe(0);

    x.publish(envelope(sessionId, 2));
    x.publishSide(sessionId, { type: "task_renamed", payload: {} });
    await settle();
    expect(yEvents).toEqual([]);
    expect(ySide).toEqual([]);
    x.shutdown();
    y.shutdown();
  });

  test("malformed messages are dropped and other listeners on the shared sub keep working", async () => {
    const yRedis = await redisPair();
    const y = createChatEventBus(yRedis);
    const otherListener: string[] = [];
    yRedis.sub.on("message", (channel: string) => otherListener.push(channel));
    const sessionId = randomUUID();
    const yEvents: AgentEventEnvelope[] = [];
    const ySide: ChatSideEvent[] = [];
    y.subscribe(sessionId, (e) => yEvents.push(e));
    y.subscribeSide(sessionId, (e) => ySide.push(e));
    await settle();

    const channel = CHAT_EVENTS_CHANNEL_PREFIX + sessionId;
    const foreign = randomUUID();
    await yRedis.pub.publish(channel, "not json");
    await yRedis.pub.publish(channel, JSON.stringify({ origin: foreign, kind: "evil", data: {} }));
    await yRedis.pub.publish(
      channel,
      JSON.stringify({ origin: foreign, kind: "event", data: { session_id: "other" } }),
    );
    await yRedis.pub.publish(channel, JSON.stringify({ origin: foreign, kind: "side", data: { type: 1 } }));
    await settle();

    expect(yEvents).toEqual([]);
    expect(ySide).toEqual([]);
    expect(otherListener.length).toBe(4);
    y.shutdown();
    expect(yRedis.sub.listenerCount("message")).toBe(1);
  });
});

describe("parseRemoteChatMessage", () => {
  test("admits only the closed kind set with an origin and object data", () => {
    expect(parseRemoteChatMessage(JSON.stringify({ origin: "a", kind: "event", data: {} }))).toEqual({
      origin: "a",
      kind: "event",
      data: {},
    });
    expect(parseRemoteChatMessage(JSON.stringify({ origin: "a", kind: "side", data: {} }))?.kind).toBe("side");
    expect(parseRemoteChatMessage(JSON.stringify({ origin: "a", kind: "other", data: {} }))).toBeNull();
    expect(parseRemoteChatMessage(JSON.stringify({ origin: 1, kind: "event", data: {} }))).toBeNull();
    expect(parseRemoteChatMessage(JSON.stringify({ origin: "a", kind: "event", data: [] }))).toBeNull();
    expect(parseRemoteChatMessage("{")).toBeNull();
  });
});
