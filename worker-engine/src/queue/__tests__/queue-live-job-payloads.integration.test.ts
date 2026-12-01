/**
 * `readLiveQueueJobPayloads` over a real Redis: real `EVAL`, real sorted-set
 * and set semantics. It replaced the orphan-session watchdog's `KEYS queue:job:*`
 * (issue #4759), so it must return exactly the jobs the queue can still run —
 * pending or active — and nothing the queue has let go of.
 *
 * Isolated on logical DB 12 and cleaned with `SCAN`, so a developer's live queue
 * on DB 0 is never touched.
 */

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import Redis from "ioredis";
import { isRedisReachable } from "@/__tests__/setup.ts";
import { createQueueManager, readLiveQueueJobPayloads } from "../queue-manager.ts";
import type { QueueConfig, QueueJob } from "../types.ts";
import { resetQueueKeys } from "./reset-queue-keys.ts";

// The logical DB goes in the URL: ioredis lets a URL's own database win over the `db` option.
const isolatedRedisUrl = new URL(process.env.REDIS_URL ?? "redis://localhost:6379");
isolatedRedisUrl.pathname = "/12";
const redis = new Redis(isolatedRedisUrl.toString(), { lazyConnect: true, maxRetriesPerRequest: 1 });
redis.on("error", () => undefined);
afterAll(() => redis.disconnect());

const describeRedis = (await isRedisReachable()) ? describe : describe.skip;

const config: QueueConfig = { global_max_active: 4, poll_interval_ms: 100 };

function createJob(id: string): QueueJob {
  return {
    id,
    run_id: `run-${id}`,
    session_key: `session-${id}`,
    priority: "normal",
    payload: { kind: "agent_turn" },
    created_at: new Date(1_000),
    attempts: 0,
  };
}

async function liveRunIds(): Promise<string[]> {
  const payloads = await readLiveQueueJobPayloads(redis);
  return payloads.map((raw) => (JSON.parse(raw) as { run_id: string }).run_id).sort();
}

describeRedis("readLiveQueueJobPayloads over a real Redis", () => {
  beforeEach(async () => {
    if (redis.status === "wait") await redis.connect();
    await resetQueueKeys(redis);
  });

  test("returns every pending and every active job, each once", async () => {
    const queue = createQueueManager(redis, config);
    await queue.enqueue(createJob("waiting"));
    await queue.enqueue(createJob("running"));
    const claimed = await queue.dequeue();
    expect(claimed).not.toBeNull();
    // `nack` adds pending before it leaves active: a job may briefly sit in both.
    await redis.zadd("queue:pending", 0, claimed?.id ?? "");

    expect(await liveRunIds()).toEqual(["run-running", "run-waiting"]);
  });

  test("ignores a payload outside both indexes: the queue can never run it", async () => {
    await redis.set("queue:job:stranded", JSON.stringify(createJob("stranded")), "EX", 60);

    expect(await liveRunIds()).toEqual([]);
  });

  test("ignores a membership whose payload is gone", async () => {
    await redis.zadd("queue:pending", 1_000, "evicted-pending");
    await redis.sadd("queue:active_set", "evicted-active");

    expect(await readLiveQueueJobPayloads(redis)).toEqual([]);
  });

  test("an acknowledged job is no longer live", async () => {
    const queue = createQueueManager(redis, config);
    await queue.enqueue(createJob("done"));
    const claimed = await queue.dequeue();
    if (!claimed) throw new Error("expected a claim");

    await queue.ack(claimed.id);

    expect(await liveRunIds()).toEqual([]);
  });

  test("a job requeued by startup recovery stays live", async () => {
    const queue = createQueueManager(redis, config);
    await queue.enqueue(createJob("restarted"));
    await queue.dequeue();

    expect(await queue.recoverStaleEntries(async () => true, { requeueRunning: true })).toBe(1);

    expect(await liveRunIds()).toEqual(["run-restarted"]);
  });
});
