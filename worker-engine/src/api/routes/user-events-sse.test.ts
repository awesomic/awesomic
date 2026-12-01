import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { UserEventBus, UserEventCallback } from "@/events/user-event-bus.ts";
import { USER_EVENTS_READY_TYPE } from "@/shared/user-events-wire.ts";
import { buildUserEventsSseResponse } from "./user-events-sse.ts";

test("SSE emits hints and reader cancellation unsubscribes without leaking timers", async () => {
  let callback: UserEventCallback | undefined,
    unsubscribed = 0;
  const bus = {
    subscribe: async (_id: string, cb: UserEventCallback) => {
      callback = cb;
    },
    unsubscribe: async () => {
      unsubscribed++;
    },
  } as unknown as UserEventBus;
  const response = buildUserEventsSseResponse(bus, new Request("https://app.test/me/events"), randomUUID());
  expect(response.headers.get("Content-Type")).toBe("text/event-stream");
  if (!response.body) throw new Error("Missing SSE stream");
  const reader = response.body.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("retry: 3000");
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: {"type":"connected","payload":{}}\n\n');
  expect(USER_EVENTS_READY_TYPE).toBe("connected");
  await Promise.resolve();
  callback?.({ type: "badges_stale", payload: {}, ts: new Date().toISOString() });
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("badges_stale");
  await reader.cancel();
  await Promise.resolve();
  expect(unsubscribed).toBe(1);
});
test("abort during pending subscribe releases the eventual subscription", async () => {
  let finish: () => void = () => {};
  let unsubscribed = 0;
  const bus = {
    subscribe: async () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    unsubscribe: async () => {
      unsubscribed++;
    },
  } as unknown as UserEventBus;
  const abort = new AbortController();
  const response = buildUserEventsSseResponse(
    bus,
    new Request("https://app.test/me/events", { signal: abort.signal }),
    randomUUID(),
  );
  abort.abort();
  finish();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(unsubscribed).toBe(1);
  await response.body?.cancel();
});

test("does not signal EventSource open before the bus subscription is ready", async () => {
  let release: (() => void) | undefined;
  const bus = {
    subscribe: async () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    unsubscribe: async () => {},
  } as unknown as UserEventBus;
  const response = buildUserEventsSseResponse(bus, new Request("https://app.test/me/events"), randomUUID());
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing SSE stream");
  const first = reader.read();
  await Promise.resolve();
  let settled = false;
  void first.then(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(settled).toBe(false);
  release?.();
  expect(new TextDecoder().decode((await first).value)).toContain("retry: 3000");
  await reader.cancel();
});

test("a failed subscribe closes the stream without sending any byte", async () => {
  const bus = {
    subscribe: async () => {
      throw new Error("redis down");
    },
    unsubscribe: async () => {},
  } as unknown as UserEventBus;
  const response = buildUserEventsSseResponse(bus, new Request("https://app.test/me/events"), randomUUID());
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing SSE stream");
  const chunks: string[] = [];
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read())
    chunks.push(new TextDecoder().decode(chunk.value));
  expect(chunks.join("")).toBe("");
});
