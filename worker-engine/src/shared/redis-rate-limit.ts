import type Redis from "ioredis";

/** Increment a fixed-window counter and repair a missing TTL without extending an existing one. */
export async function incrementFixedWindow(redis: Redis, key: string, windowSec: number): Promise<number> {
  const current = await redis.incr(key);
  // This remains two commands (not fully atomic); callers preserve their fail-open handling.
  await redis.expire(key, windowSec, "NX");
  return current;
}
