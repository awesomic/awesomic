import { afterEach, expect, test } from "bun:test";
import { USER_EVENTS_READY_TYPE } from "../../../worker-engine/src/shared/user-events-wire.ts";
import { READY_TYPE, subscribeUserChatEvents } from "./chat-events";

class Source {
  static instances: Source[] = [];
  closed = false;
  onmessage: ((e: { data: string }) => void) | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    Source.instances.push(this);
  }
  close() {
    this.closed = true;
  }
  emit(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
}
const original = globalThis.EventSource;
afterEach(() => {
  globalThis.EventSource = original;
  Source.instances = [];
});
test("shared stream invalidates equal timestamp activity hints and reconnects", () => {
  globalThis.EventSource = Source as unknown as typeof EventSource;
  const received: string[] = [];
  const stop = subscribeUserChatEvents("test-token", (e) => received.push(e.type));
  const second = subscribeUserChatEvents("test-token", () => {});
  expect(Source.instances).toHaveLength(1);
  const source = Source.instances[0];
  if (!source) throw Error("stream not created");
  source.emit({ type: "chat_activity", payload: { chat_id: "chat", last_activity_at: "same" } });
  source.emit({ type: "chat_activity", payload: { chat_id: "chat", last_activity_at: "same" } });
  source.emit({ type: "connected", payload: {} });
  expect(received).toEqual(["chat_activity", "chat_activity", "connected"]);
  stop();
  expect(source.closed).toBe(false);
  second();
  expect(source.closed).toBe(true);
});
test("malformed envelopes are ignored and changing identity closes previous stream", () => {
  globalThis.EventSource = Source as unknown as typeof EventSource;
  const received: unknown[] = [];
  const stop = subscribeUserChatEvents("first", (e) => received.push(e));
  const first = Source.instances[0];
  if (!first) throw Error("stream not created");
  first.emit({ type: "chat_activity", payload: [] });
  first.emit(null);
  expect(received).toHaveLength(0);
  const second = subscribeUserChatEvents("second", () => {});
  expect(first.closed).toBe(true);
  second();
  stop();
});

test("connected listeners share one stream and disconnect enables fallback", () => {
  globalThis.EventSource = Source as unknown as typeof EventSource;
  const firstEvents: string[] = [],
    secondEvents: string[] = [];
  const stop = subscribeUserChatEvents("connected", (event) => firstEvents.push(event.type));
  const source = Source.instances[0];
  if (!source) throw Error("stream not created");
  source.emit({ type: "connected", payload: {} });
  const second = subscribeUserChatEvents("connected", (event) => secondEvents.push(event.type));
  expect(Source.instances).toHaveLength(1);
  expect(secondEvents).toEqual(["connected"]);
  source.onerror?.();
  expect(firstEvents).toEqual(["connected", "disconnected"]);
  expect(secondEvents).toEqual(["connected", "disconnected"]);
  const lateEvents: string[] = [];
  const late = subscribeUserChatEvents("connected", (event) => lateEvents.push(event.type));
  expect(lateEvents).toEqual(["disconnected"]);
  stop();
  second();
  late();
});

test("only a stream that dropped and came back reports `reconnected`", () => {
  globalThis.EventSource = Source as unknown as typeof EventSource;
  const received: string[] = [];
  const stop = subscribeUserChatEvents("drops", (e) => received.push(e.type));
  const source = Source.instances[0];
  if (!source) throw Error("stream not created");
  source.emit({ type: "connected", payload: {} });
  expect(received).toEqual(["connected"]);
  source.onerror?.();
  source.emit({ type: "connected", payload: {} });
  expect(received).toEqual(["connected", "disconnected", "reconnected"]);
  stop();
});

test("a stream opened again after every listener left starts as a first connect", () => {
  globalThis.EventSource = Source as unknown as typeof EventSource;
  const received: string[] = [];
  const first = subscribeUserChatEvents("again", () => {});
  Source.instances[0]?.emit({ type: "connected", payload: {} });
  first();
  const second = subscribeUserChatEvents("again", (e) => received.push(e.type));
  Source.instances[1]?.emit({ type: "connected", payload: {} });
  expect(received).toEqual(["connected"]);
  second();
});

test("a stream that failed before its first open reports `reconnected` once it opens", () => {
  globalThis.EventSource = Source as unknown as typeof EventSource;
  const received: string[] = [];
  const stop = subscribeUserChatEvents("flaky", (e) => received.push(e.type));
  const source = Source.instances[0];
  if (!source) throw Error("stream not created");
  source.onerror?.();
  source.emit({ type: "connected", payload: {} });
  expect(received).toEqual(["disconnected", "reconnected"]);
  stop();
});

test("legacy workers get a bounded readiness fallback after transport open", async () => {
  globalThis.EventSource = Source as unknown as typeof EventSource;
  const received: string[] = [];
  const stop = subscribeUserChatEvents("legacy", (event) => received.push(event.type));
  const source = Source.instances[0];
  if (!source) throw Error("stream not created");
  source.onopen?.();
  await new Promise((resolve) => setTimeout(resolve, 900));
  expect(received).toEqual([]);
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(received).toEqual(["connected"]);
  stop();
});

test("token changes cancel a pending legacy readiness fallback", async () => {
  globalThis.EventSource = Source as unknown as typeof EventSource;
  const received: string[] = [];
  const stopFirst = subscribeUserChatEvents("old-token", () => {});
  Source.instances[0]?.onopen?.();
  const stopSecond = subscribeUserChatEvents("new-token", (event) => received.push(event.type));
  await new Promise((resolve) => setTimeout(resolve, 1050));
  expect(received).toEqual([]);
  Source.instances[1]?.emit({ type: "connected", payload: {} });
  expect(received).toEqual(["connected"]);
  stopFirst();
  stopSecond();
});

test("the UI waits for the exact readiness type the worker sends", () => {
  expect(READY_TYPE).toBe(USER_EVENTS_READY_TYPE);
});
