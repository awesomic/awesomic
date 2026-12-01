// worker-engine/src/sandbox/__tests__/proxy-rate-limit.test.ts
import { describe, expect, test } from "bun:test";
import type { Redis } from "ioredis";
import {
  PROXY_RATE_LIMIT_KEY_PREFIX,
  proxyRateLimitKey,
  RedisSlidingWindowRateLimiter,
  SlidingWindowRateLimiter,
} from "../proxy/rate-limit.ts";

describe("SlidingWindowRateLimiter", () => {
  test("allows up to maxRequests within the window, then denies", () => {
    const now = 1_000;
    const limiter = new SlidingWindowRateLimiter({ windowMs: 1_000, maxRequests: 3 }, () => now);
    expect(limiter.check("sbx").allowed).toBe(true);
    expect(limiter.check("sbx").allowed).toBe(true);
    expect(limiter.check("sbx").allowed).toBe(true);
    const denied = limiter.check("sbx");
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBeGreaterThan(0);
  });

  test("recovers once the oldest hit ages out of the window", () => {
    let now = 0;
    const limiter = new SlidingWindowRateLimiter({ windowMs: 1_000, maxRequests: 2 }, () => now);
    expect(limiter.check("sbx").allowed).toBe(true); // t=0
    now = 500;
    expect(limiter.check("sbx").allowed).toBe(true); // t=500
    expect(limiter.check("sbx").allowed).toBe(false); // window full
    now = 1_001; // first hit (t=0) now expired
    expect(limiter.check("sbx").allowed).toBe(true);
  });

  test("budgets are independent per sandbox key", () => {
    const now = 0;
    const limiter = new SlidingWindowRateLimiter({ windowMs: 1_000, maxRequests: 1 }, () => now);
    expect(limiter.check("a").allowed).toBe(true);
    expect(limiter.check("a").allowed).toBe(false);
    // A different sandbox is unaffected by a's exhausted budget.
    expect(limiter.check("b").allowed).toBe(true);
  });

  test("retryAfterMs reflects time until the oldest hit expires", () => {
    let now = 0;
    const limiter = new SlidingWindowRateLimiter({ windowMs: 1_000, maxRequests: 1 }, () => now);
    limiter.check("sbx"); // t=0
    now = 200;
    const denied = limiter.check("sbx");
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBe(800); // 0 + 1000 - 200
  });
});

describe("RedisSlidingWindowRateLimiter (cross-worker)", () => {
  function fakeRedis(evalImpl: (args: unknown[]) => Promise<unknown>): { redis: Redis; calls: unknown[][] } {
    const calls: unknown[][] = [];
    const redis = {
      eval: (...args: unknown[]) => {
        calls.push(args);
        return evalImpl(args);
      },
    } as unknown as Redis;
    return { redis, calls };
  }

  test("allows when the Lua script reports under the cap, keyed under the prefix", async () => {
    const { redis, calls } = fakeRedis(async () => [1, 0]);
    const limiter = new RedisSlidingWindowRateLimiter(redis, { windowMs: 1000, maxRequests: 600 }, () => 42);
    const decision = await limiter.check("chat-abc");
    expect(decision).toEqual({ allowed: true, retryAfterMs: 0 });
    // KEYS[1] is the namespaced key; ARGV carries now/window/max.
    expect(calls[0]?.[2]).toBe(`${PROXY_RATE_LIMIT_KEY_PREFIX}chat-abc`);
    expect(calls[0]?.[3]).toBe("42");
  });

  test("denies with retryAfterMs when the script reports the window is full", async () => {
    const { redis } = fakeRedis(async () => [0, 800]);
    const limiter = new RedisSlidingWindowRateLimiter(redis, { windowMs: 1000, maxRequests: 1 });
    const decision = await limiter.check("chat-x");
    expect(decision.allowed).toBe(false);
    expect(decision.retryAfterMs).toBe(800);
  });

  test("FAILS OPEN on a Redis error (a blip must not 429 every in-sandbox call)", async () => {
    const { redis } = fakeRedis(async () => {
      throw new Error("redis down");
    });
    const limiter = new RedisSlidingWindowRateLimiter(redis, { windowMs: 1000, maxRequests: 1 });
    const decision = await limiter.check("chat-x");
    expect(decision).toEqual({ allowed: true, retryAfterMs: 0 });
  });
});

describe("proxyRateLimitKey", () => {
  test("two chats on one shared project VM never share a rate-limit bucket", () => {
    const vm = "pvm-20000000-0000-4000-8000-000000000002";
    const limiter = new SlidingWindowRateLimiter({ windowMs: 1_000, maxRequests: 1 }, () => 1_000);
    expect(limiter.check(proxyRateLimitKey(vm, "session-a")).allowed).toBe(true);
    expect(limiter.check(proxyRateLimitKey(vm, "session-a")).allowed).toBe(false);
    expect(limiter.check(proxyRateLimitKey(vm, "session-b")).allowed).toBe(true);
    expect(proxyRateLimitKey("chat-task", null)).toBe("chat-task");
  });
});
