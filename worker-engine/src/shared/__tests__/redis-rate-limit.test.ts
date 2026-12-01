import { describe, expect, test } from "bun:test";
import { incrementFixedWindow } from "../redis-rate-limit.ts";

function fakeRedis(initialTtl = -1) {
  let count = 0;
  let ttl = initialTtl;
  let failExpire = false;
  return {
    async incr() {
      count += 1;
      return count;
    },
    async expire(_key: string, seconds: number, mode?: string) {
      if (failExpire) throw new Error("injected expiry failure");
      if (mode !== "NX" || ttl < 0) ttl = seconds;
      return 1;
    },
    get count() {
      return count;
    },
    get ttl() {
      return ttl;
    },
    set fail(value: boolean) {
      failExpire = value;
    },
  } as any;
}

describe("incrementFixedWindow", () => {
  test("repairs a missing TTL", async () => {
    const redis = fakeRedis();
    expect(await incrementFixedWindow(redis, "k", 60)).toBe(1);
    expect(redis.ttl).toBe(60);
  });

  test("preserves an existing TTL", async () => {
    const redis = fakeRedis(17);
    expect(await incrementFixedWindow(redis, "k", 60)).toBe(1);
    expect(redis.ttl).toBe(17);
  });

  test("surfaces a lost expiry for caller fail-open handling", async () => {
    const redis = fakeRedis();
    redis.fail = true;
    await expect(incrementFixedWindow(redis, "k", 60)).rejects.toThrow("injected expiry failure");
    expect(redis.count).toBe(1);
  });
});
