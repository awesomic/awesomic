import { expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { createChatPushCoalescer } from "./chat-push-coalescer.ts";

test("five messages in 30 seconds send immediately once then one summary", async () => {
  let now = 1000,
    last: Date | null = null,
    sends = 0,
    summaries = 0;
  const callbacks: (() => Promise<void>)[] = [];
  const coalesce = createChatPushCoalescer({
    pool: { query: async () => ({ rows: last ? [{ created_at: last }] : [] }) } as unknown as PgPool,
    now: () => new Date(now),
    schedule: (fn, delay) => {
      expect(delay).toBe(29000);
      callbacks.push(fn);
    },
  });
  const send = async () => {
    sends++;
    last = new Date(now);
  };
  const summary = async (since: Date) => {
    summaries++;
    expect(since.getTime()).toBe(1000);
  };
  await coalesce("user", "chat", send, summary);
  for (let i = 0; i < 4; i++) {
    now = 2000 + i;
    await coalesce("user", "chat", send, summary);
  }
  expect(sends).toBe(1);
  expect(summaries).toBe(0);
  expect(callbacks).toHaveLength(1);
  now = 31000;
  await callbacks[0]?.();
  expect(summaries).toBe(1);
});

test("shared Redis coalesces workers and a live reservation delays rather than drops summary", async () => {
  let now = 0,
    last: Date | null = null,
    sends = 0,
    summaries = 0;
  const keys = new Map<string, number>();
  const timers: { at: number; fn: () => Promise<void> }[] = [];
  const redis = {
    set: async (key: string, _value: string, _px: string, ttl: number, nx?: string) => {
      if (nx && (keys.get(key) ?? -1) > now) return null;
      keys.set(key, now + ttl);
      return "OK";
    },
    pttl: async (key: string) => Math.max(-2, (keys.get(key) ?? -2) - now),
  };
  const deps = {
    pool: { query: async () => ({ rows: last ? [{ created_at: last }] : [] }) } as unknown as PgPool,
    redis: redis as unknown as import("ioredis").default,
    now: () => new Date(now),
    schedule: (fn: () => Promise<void>, delay: number) => timers.push({ at: now + delay, fn }),
  };
  const a = createChatPushCoalescer(deps),
    b = createChatPushCoalescer(deps);
  const send = async () => {
    sends++;
    last = new Date(now - 100);
  };
  const summary = async () => {
    summaries++;
  };
  await a("u", "c", send, summary);
  now = 1000;
  await b("u", "c", send, summary);
  await a("u", "c", send, summary);
  expect(timers).toHaveLength(1);
  now = timers[0]!.at;
  await timers[0]!.fn();
  expect(summaries).toBe(0);
  expect(timers).toHaveLength(2);
  now = 30000;
  await timers[1]!.fn();
  expect(sends).toBe(1);
  expect(summaries).toBe(1);
});

test("no Redis concurrent arrivals reserve one send and summary rereads winning ledger", async () => {
  let now = 1000,
    sends = 0,
    since = 0;
  const callbacks: (() => Promise<void>)[] = [];
  const coalesce = createChatPushCoalescer({
    pool: { query: async () => ({ rows: [{ created_at: new Date(1100) }] }) } as unknown as PgPool,
    now: () => new Date(now),
    schedule: (fn) => callbacks.push(fn),
  });
  await Promise.all(
    Array.from({ length: 8 }, () =>
      coalesce(
        "u",
        "c",
        async () => {
          sends++;
          await Promise.resolve();
        },
        async (start) => {
          since = start.getTime();
        },
        null,
      ),
    ),
  );
  expect(sends).toBe(1);
  expect(callbacks).toHaveLength(1);
  now = 31000;
  await callbacks[0]?.();
  expect(since).toBe(1100);
});

test("failed timer releases pending summary so next arrival can retry", async () => {
  let fail = true;
  const callbacks: (() => Promise<void>)[] = [];
  const coalesce = createChatPushCoalescer({
    pool: { query: async () => ({ rows: [] }) } as unknown as PgPool,
    redis: {
      set: async () => "OK",
      pttl: async () => {
        if (fail) throw Error("redis down");
        return -2;
      },
    },
    now: () => new Date(1000),
    schedule: (fn) => callbacks.push(fn),
  });
  const invoke = () =>
    coalesce(
      "u",
      "c",
      async () => {},
      async () => {},
      new Date(0),
    );
  await invoke();
  await expect(callbacks[0]?.()).rejects.toThrow("redis down");
  fail = false;
  await invoke();
  expect(callbacks).toHaveLength(2);
});
