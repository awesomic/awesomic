import type Redis from "ioredis";

/**
 * Test-only reset of every queue key on an isolated logical DB. Bounded:
 * `SCAN` with a COUNT hint, never `KEYS`, so a populated DB is never blocked
 * for the length of the sweep. Production code has no equivalent — a live
 * queue is never wiped.
 */
export async function resetQueueKeys(redis: Redis): Promise<void> {
  await redis.del("queue:pending", "queue:active_set", "queue:enqueue_times", "queue:latencies");
  for (const pattern of ["queue:job:*", "queue:enqueue_receipt:*", "queue:defer_receipt:*"]) {
    let cursor = "0";
    do {
      const [next, keys] = await redis.scan(cursor, "MATCH", pattern, "COUNT", 100);
      cursor = next;
      if (keys.length > 0) await redis.del(...keys);
    } while (cursor !== "0");
  }
}
