import { describe, expect, test } from "bun:test";
import type Redis from "ioredis";
import { evaluateLoginLockout, LOGIN_FAIL_WINDOW_SEC, loginFailKey, recordLoginFailure } from "../login-lockout.ts";

/**
 * `states` is the queue of Redis answers, one per read round. A single entry
 * means every re-read sees the same state; more entries let a test model a key
 * that changes between rounds.
 */
function fakeRedis(states: Array<{ attempts: number | null; ttl: number }>, expireReply = 1) {
  let round = 0;
  const reads: number[] = [];
  const expires: Array<{ key: string; seconds: number; mode?: string }> = [];
  const current = () => {
    const state = states[Math.min(round, states.length - 1)];
    if (!state) throw new Error("fakeRedis needs at least one state");
    return state;
  };
  return {
    reads,
    expires,
    get rounds() {
      return round;
    },
    async get(_key: string) {
      const state = current();
      reads.push(round);
      return state.attempts === null ? null : String(state.attempts);
    },
    async ttl(_key: string) {
      const ttl = current().ttl;
      round += 1;
      return ttl;
    },
    async expire(key: string, seconds: number, mode?: string) {
      expires.push({ key, seconds, mode });
      return expireReply;
    },
    async incr(_key: string) {
      return 1;
    },
  } as unknown as Redis & {
    reads: number[];
    expires: Array<{ key: string; seconds: number; mode?: string }>;
    rounds: number;
  };
}

describe("evaluateLoginLockout", () => {
  test("lets an account below the threshold through", async () => {
    const redis = fakeRedis([{ attempts: 4, ttl: 900 }]);
    expect(await evaluateLoginLockout(redis, "a@b.com")).toEqual({ locked: false });
  });

  test("locks with the remaining window when the counter still has one", async () => {
    const redis = fakeRedis([{ attempts: 5, ttl: 120 }]);
    expect(await evaluateLoginLockout(redis, "a@b.com")).toEqual({ locked: true, retryAfterSec: 120 });
    expect(redis.expires).toHaveLength(0);
  });

  test("repairs a counter that lost its window instead of locking forever", async () => {
    const redis = fakeRedis([{ attempts: 7, ttl: -1 }]);
    const result = await evaluateLoginLockout(redis, "a@b.com");

    expect(result).toEqual({ locked: true, retryAfterSec: LOGIN_FAIL_WINDOW_SEC });
    expect(redis.expires).toEqual([{ key: loginFailKey("a@b.com"), seconds: LOGIN_FAIL_WINDOW_SEC, mode: undefined }]);
  });

  test("does not lock when the counter disappeared between the two reads", async () => {
    const redis = fakeRedis([
      { attempts: 6, ttl: -2 },
      { attempts: null, ttl: -2 },
    ]);
    expect(await evaluateLoginLockout(redis, "a@b.com")).toEqual({ locked: false });
  });

  test("locks after the re-read still finds a counter over the threshold", async () => {
    const redis = fakeRedis([
      { attempts: 6, ttl: -2 },
      { attempts: 6, ttl: 300 },
    ]);
    expect(await evaluateLoginLockout(redis, "a@b.com")).toEqual({ locked: true, retryAfterSec: 300 });
  });

  test("does not lock when a repaired counter vanished under the repair", async () => {
    const redis = fakeRedis([{ attempts: 5, ttl: -1 }], 0);
    expect(await evaluateLoginLockout(redis, "a@b.com")).toEqual({ locked: false });
  });

  test("re-reads at most once, so a flapping key cannot loop", async () => {
    const redis = fakeRedis([{ attempts: 9, ttl: -2 }]);
    expect(await evaluateLoginLockout(redis, "a@b.com")).toEqual({ locked: false });
    expect(redis.rounds).toBe(2);
  });

  test("never reports a lockout without a positive retry time", async () => {
    for (const ttl of [-1, -2, 0]) {
      const redis = fakeRedis([{ attempts: 5, ttl }], 0);
      const result = await evaluateLoginLockout(redis, "a@b.com");
      if (result.locked) expect(result.retryAfterSec).toBeGreaterThan(0);
    }
  });

  test("never resets the attempt counter", async () => {
    const redis = fakeRedis([{ attempts: 5, ttl: -1 }]);
    await evaluateLoginLockout(redis, "a@b.com");
    expect(redis.expires.every((call) => call.seconds === LOGIN_FAIL_WINDOW_SEC)).toBe(true);
  });
});

describe("recordLoginFailure", () => {
  test("gives a new counter its window and never extends a live one", async () => {
    const calls: Array<{ seconds: number; mode?: string }> = [];
    const redis = {
      async incr() {
        return 1;
      },
      async expire(_key: string, seconds: number, mode?: string) {
        calls.push({ seconds, mode });
        return 1;
      },
    } as unknown as Redis;

    await recordLoginFailure(redis, "a@b.com");
    await recordLoginFailure(redis, "a@b.com");

    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.seconds === LOGIN_FAIL_WINDOW_SEC && call.mode === "NX")).toBe(true);
  });
});
