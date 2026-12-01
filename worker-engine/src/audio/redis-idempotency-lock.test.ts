import { describe, expect, test } from "bun:test";
import { DEFAULT_WHISPER_TIMEOUT_MS } from "./openai-whisper.ts";
import { createRedisIdempotencyLock } from "./redis-idempotency-lock.ts";

describe("createRedisIdempotencyLock", () => {
  test("executes while holding a token-owned Redis lock and releases it", async () => {
    const calls: unknown[][] = [];
    const redis = {
      set: async (...args: unknown[]) => {
        calls.push(args);
        return "OK";
      },
      eval: async (...args: unknown[]) => {
        calls.push(args);
        return 1;
      },
    };
    const lock = createRedisIdempotencyLock(redis as never);
    expect(await lock.runExclusive("user:key", async () => "done")).toBe("done");
    expect(calls[0]).toEqual([
      "audio-transcription:user:key",
      expect.any(String),
      "PX",
      DEFAULT_WHISPER_TIMEOUT_MS + 15_000,
      "NX",
    ]);
    expect(calls[1]?.[1]).toBe(1);
    expect(calls[1]?.[2]).toBe("audio-transcription:user:key");
  });

  test("waits and retries when another worker holds the lock", async () => {
    let attempts = 0;
    const redis = {
      set: async () => (++attempts === 1 ? null : "OK"),
      eval: async () => 1,
    };
    const lock = createRedisIdempotencyLock(redis as never, { retryDelayMs: 1 });
    expect(await lock.runExclusive("user:key", async () => "done")).toBe("done");
    expect(attempts).toBe(2);
  });

  test("does not replace a successful operation with a non-essential release error", async () => {
    const redis = {
      set: async () => "OK",
      eval: async () => {
        throw new Error("redis unavailable during release");
      },
    };
    const lock = createRedisIdempotencyLock(redis as never);
    expect(await lock.runExclusive("user:key", async () => "done")).toBe("done");
  });
});

describe("the lease outlives the work it guards", () => {
  test("the default TTL is longer than the provider call it protects", async () => {
    const setArgs: unknown[][] = [];
    const redis = {
      set: async (...args: unknown[]) => {
        setArgs.push(args);
        return "OK";
      },
      eval: async () => 1,
    };
    const lock = createRedisIdempotencyLock(redis as never);

    await lock.runExclusive("user:key", async () => "done");

    const ttlMs = setArgs[0]?.[3] as number;
    // A lease that can expire mid-transcription lets a second delivery of the
    // same idempotency key start its own provider call. Billing survives it
    // (the usage insert is ON CONFLICT), but the provider is paid twice.
    expect(ttlMs).toBeGreaterThan(DEFAULT_WHISPER_TIMEOUT_MS);
  });
});
