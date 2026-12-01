import { describe, expect, test } from "bun:test";
import { createRateLimiter } from "../middleware/rate-limit.ts";

function createMockRedis() {
  const store = new Map<string, { count: number; ttl: number }>();

  return {
    async incr(key: string) {
      const entry = store.get(key) ?? { count: 0, ttl: -1 };
      entry.count += 1;
      store.set(key, entry);
      return entry.count;
    },
    async expire(key: string, seconds: number, mode?: string) {
      const entry = store.get(key);
      if (entry && (mode !== "NX" || entry.ttl < 0)) entry.ttl = seconds;
      return 1;
    },
    async ttl(key: string) {
      return store.get(key)?.ttl ?? -1;
    },
    async get(key: string) {
      const entry = store.get(key);
      return entry ? String(entry.count) : null;
    },
    _store: store,
  } as any;
}

describe("rate-limit", () => {
  test("allows requests under the limit", async () => {
    const redis = createMockRedis();
    const limiter = createRateLimiter(redis, { maxRequests: 3, windowSec: 60 });

    expect(await limiter.check("1.2.3.4")).toBeNull();
    expect(await limiter.check("1.2.3.4")).toBeNull();
    expect(await limiter.check("1.2.3.4")).toBeNull();
  });

  test("blocks requests over the limit with 429", async () => {
    const redis = createMockRedis();
    const limiter = createRateLimiter(redis, { maxRequests: 2, windowSec: 60 });

    expect(await limiter.check("1.2.3.4")).toBeNull();
    expect(await limiter.check("1.2.3.4")).toBeNull();

    const response = await limiter.check("1.2.3.4");
    expect(response).not.toBeNull();
    expect(response?.status).toBe(429);

    const body = (await response?.json()) as Record<string, unknown>;
    expect(body.code).toBe("RATE_LIMITED");
    expect(response?.headers.get("Retry-After")).toBeTruthy();
  });

  test("tracks IPs independently", async () => {
    const redis = createMockRedis();
    const limiter = createRateLimiter(redis, { maxRequests: 1, windowSec: 60 });

    expect(await limiter.check("1.1.1.1")).toBeNull();
    expect(await limiter.check("2.2.2.2")).toBeNull();

    // First IP is now over limit
    const response = await limiter.check("1.1.1.1");
    expect(response).not.toBeNull();
    expect(response?.status).toBe(429);
  });

  test("peek reports the 429 the next check would return, without charging the bucket", async () => {
    const redis = createMockRedis();
    const limiter = createRateLimiter(redis, { maxRequests: 2, windowSec: 60 });

    expect(await limiter.peek("1.2.3.4")).toBeNull();
    expect(redis._store.has("rl:1.2.3.4")).toBe(false);
    await limiter.check("1.2.3.4");
    expect(await limiter.peek("1.2.3.4")).toBeNull();
    await limiter.check("1.2.3.4");

    const response = await limiter.peek("1.2.3.4");
    expect(response?.status).toBe(429);
    expect(((await response?.json()) as Record<string, unknown>).code).toBe("RATE_LIMITED");
    expect(redis._store.get("rl:1.2.3.4")?.count).toBe(2);
  });

  test("peek leaves a full bucket that lost its expiry to check, which repairs the window", async () => {
    const redis = createMockRedis();
    const limiter = createRateLimiter(redis, { maxRequests: 2, windowSec: 60 });
    redis._store.set("rl:9.9.9.9", { count: 2, ttl: -1 });

    expect(await limiter.peek("9.9.9.9")).toBeNull();
    expect((await limiter.check("9.9.9.9"))?.status).toBe(429);
    expect(redis._store.get("rl:9.9.9.9")?.ttl).toBe(60);
    expect((await limiter.peek("9.9.9.9"))?.status).toBe(429);
  });

  test("fails open when redis is null/broken", async () => {
    const limiter = createRateLimiter(null as any, { maxRequests: 1, windowSec: 60 });
    expect(await limiter.check("1.2.3.4")).toBeNull();
    expect(await limiter.peek("1.2.3.4")).toBeNull();
  });

  test("sets TTL on first request only", async () => {
    const redis = createMockRedis();
    const limiter = createRateLimiter(redis, { maxRequests: 10, windowSec: 30 });

    await limiter.check("5.5.5.5");
    expect(redis._store.get("rl:5.5.5.5")?.ttl).toBe(30);

    // Second request should not reset TTL
    redis._store.get("rl:5.5.5.5")!.ttl = 15; // simulate time passing
    await limiter.check("5.5.5.5");
    expect(redis._store.get("rl:5.5.5.5")?.ttl).toBe(15); // unchanged
  });

  test("repairs a window whose expiry was lost", async () => {
    const redis = createMockRedis();
    const limiter = createRateLimiter(redis, { maxRequests: 10, windowSec: 30 });

    await limiter.check("6.6.6.6");
    // A lost EXPIRE reply, an eviction, or a manual reset leaves the counter
    // without a TTL. Before the repair the key stayed forever.
    redis._store.get("rl:6.6.6.6")!.ttl = -1;

    await limiter.check("6.6.6.6");
    expect(redis._store.get("rl:6.6.6.6")?.ttl).toBe(30);
  });

  test("fails open when the expiry command throws", async () => {
    const redis = createMockRedis();
    redis.expire = async () => {
      throw new Error("injected expiry failure");
    };
    const limiter = createRateLimiter(redis, { maxRequests: 1, windowSec: 60 });

    expect(await limiter.check("7.7.7.7")).toBeNull();
    expect(await limiter.check("7.7.7.7")).toBeNull();
  });
});
