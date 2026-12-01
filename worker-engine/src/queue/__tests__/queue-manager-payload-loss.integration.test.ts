/**
 * The payload-loss signal, driven through a real Redis.
 *
 * `queue-manager.test.ts` runs against MockRedis, which reimplements every Lua
 * script in TypeScript. That proves how the manager reads a reply shape; it
 * cannot prove the shipped Lua produces it. These cases close exactly that gap:
 * real `EVAL`, real cjson, real sorted-set and set semantics, asserting that a
 * membership whose payload is gone reaches the caller as one structured event.
 *
 * Isolated on logical DB 15 and cleaned key-by-key, so a developer's live queue
 * on DB 0 is never touched.
 */

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import Redis from "ioredis";
import { isRedisReachable } from "@/__tests__/setup.ts";
import type { Logger } from "@/shared/logger.ts";
import { createQueueManager } from "../queue-manager.ts";
import type { QueueConfig, QueueJob } from "../types.ts";
import { resetQueueKeys } from "./reset-queue-keys.ts";

const ISOLATED_DB = 15;
const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  lazyConnect: true,
  maxRetriesPerRequest: 1,
  db: ISOLATED_DB,
});

afterAll(() => redis.disconnect());

const REDIS_AVAILABLE = await isRedisReachable();
const describeRedis = REDIS_AVAILABLE ? describe : describe.skip;

const config: QueueConfig = { global_max_active: 4, poll_interval_ms: 100 };

function createJob(overrides: Partial<QueueJob> = {}): QueueJob {
  return {
    id: "job-1",
    run_id: "run-1",
    session_key: "session-1",
    payload: { kind: "agent_turn" },
    created_at: new Date(1000),
    attempts: 0,
    ...overrides,
  } as QueueJob;
}

type Warning = { msg: string; extra?: Record<string, unknown> };

function capturingLogger(sink: Warning[]): Pick<Logger, "warn"> {
  return { warn: (msg, extra) => sink.push({ msg, extra }) };
}

function payloadEvents(warnings: Warning[]): Array<Record<string, unknown>> {
  return warnings
    .map((warning) => warning.extra ?? {})
    .filter((extra) => String(extra.event ?? "").startsWith("queue_job_payload_"));
}

describeRedis("queue payload loss over a real Redis", () => {
  beforeEach(async () => {
    if (redis.status === "wait") await redis.connect();
    await resetQueueKeys(redis);
  });

  test("the claim script reports an active membership whose payload Redis no longer holds", async () => {
    const warnings: Warning[] = [];
    const queue = createQueueManager(redis, config, { logger: capturingLogger(warnings) });
    await redis.sadd("queue:active_set", "evicted-job");

    expect(await queue.dequeue()).toBeNull();

    expect(payloadEvents(warnings)).toEqual([
      {
        event: "queue_job_payload_missing",
        queue_state: "active",
        detection_path: "claim_script",
        pruned_count: 1,
        replacement_accepted: false,
      },
    ]);
    expect(await redis.sismember("queue:active_set", "evicted-job")).toBe(0);
  });

  test("the claim script reports a pending membership whose payload Redis no longer holds", async () => {
    const warnings: Warning[] = [];
    const queue = createQueueManager(redis, config, { logger: capturingLogger(warnings) });
    await redis.zadd("queue:pending", 1000, "evicted-job");

    expect(await queue.dequeue()).toBeNull();

    expect(payloadEvents(warnings)).toEqual([
      {
        event: "queue_job_payload_missing",
        queue_state: "pending",
        detection_path: "claim_script",
        pruned_count: 1,
        replacement_accepted: false,
      },
    ]);
    expect(await redis.zscore("queue:pending", "evicted-job")).toBeNull();
  });

  test("enqueue reports that it replaced stale membership, and the turn still goes through", async () => {
    const warnings: Warning[] = [];
    const queue = createQueueManager(redis, config, { logger: capturingLogger(warnings) });
    await redis.zadd("queue:pending", 500, "message-1");
    await redis.zadd("queue:enqueue_times", 500, "message-1");

    await queue.enqueue(createJob({ id: "message-1", created_at: new Date(1000) }));

    expect(payloadEvents(warnings)).toEqual([
      {
        event: "queue_job_payload_missing",
        queue_state: "pending",
        detection_path: "enqueue_replacement",
        pruned_count: 1,
        replacement_accepted: true,
      },
    ]);
    expect((await queue.dequeue())?.id).toBe("message-1");
  });

  test("enqueue names the ACTIVE surface when that is where the stale membership was", async () => {
    const warnings: Warning[] = [];
    const queue = createQueueManager(redis, config, { logger: capturingLogger(warnings) });
    await redis.sadd("queue:active_set", "message-1");

    await queue.enqueue(createJob({ id: "message-1", created_at: new Date(1000) }));

    expect(payloadEvents(warnings)).toEqual([
      {
        event: "queue_job_payload_missing",
        queue_state: "active",
        detection_path: "enqueue_replacement",
        pruned_count: 1,
        replacement_accepted: true,
      },
    ]);
    expect(await redis.sismember("queue:active_set", "message-1")).toBe(0);
  });

  test("real cjson refuses an undecodable payload as unusable rather than lost", async () => {
    const warnings: Warning[] = [];
    const queue = createQueueManager(redis, config, { logger: capturingLogger(warnings) });
    await redis.set("queue:job:broken-job", "{not json");
    await redis.zadd("queue:pending", 1000, "broken-job");

    expect(await queue.dequeue()).toBeNull();

    expect(payloadEvents(warnings)).toEqual([
      {
        event: "queue_job_payload_unusable",
        queue_state: "pending",
        detection_path: "claim_script",
        pruned_count: 1,
      },
    ]);
    expect(await redis.zscore("queue:pending", "broken-job")).toBeNull();
  });

  /**
   * The active twin of the case above. An undecodable ACTIVE payload used to be
   * read, fail `cjson.decode`, and then be silently skipped: the membership
   * stayed in `queue:active_set`, so `SCARD` kept counting it against
   * `global_max_active`. Enough of them and every later claim returns empty
   * forever. The pending loop already pruned and reported its equivalent.
   */
  test("real cjson prunes and reports an undecodable ACTIVE payload instead of holding its capacity", async () => {
    const warnings: Warning[] = [];
    const queue = createQueueManager(redis, config, { logger: capturingLogger(warnings) });
    await redis.set("queue:job:corrupt-active", "{not json");
    await redis.sadd("queue:active_set", "corrupt-active");
    await redis.set("queue:job:healthy-job", JSON.stringify(createJob({ id: "healthy-job" })));
    await redis.zadd("queue:pending", 1000, "healthy-job");

    const claimed = await queue.dequeue();

    expect(claimed?.id).toBe("healthy-job");
    expect(await redis.sismember("queue:active_set", "corrupt-active")).toBe(0);
    expect(payloadEvents(warnings)).toEqual([
      {
        event: "queue_job_payload_unusable",
        queue_state: "active",
        detection_path: "claim_script",
        pruned_count: 1,
      },
    ]);
  });

  test("undecodable ACTIVE payloads cannot permanently exhaust queue capacity", async () => {
    const warnings: Warning[] = [];
    const queue = createQueueManager(redis, config, { logger: capturingLogger(warnings) });
    // Exactly global_max_active corrupt memberships: before the fix SCARD stayed
    // at the cap and the claim returned empty on every later call.
    for (let i = 0; i < config.global_max_active; i += 1) {
      await redis.set(`queue:job:corrupt-${i}`, "{not json");
      await redis.sadd("queue:active_set", `corrupt-${i}`);
    }
    await redis.set("queue:job:healthy-job", JSON.stringify(createJob({ id: "healthy-job" })));
    await redis.zadd("queue:pending", 1000, "healthy-job");

    const claimed = await queue.dequeue();

    expect(claimed?.id).toBe("healthy-job");
    expect(await redis.smembers("queue:active_set")).toEqual(["healthy-job"]);
    expect(payloadEvents(warnings)).toEqual([
      {
        event: "queue_job_payload_unusable",
        queue_state: "active",
        detection_path: "claim_script",
        pruned_count: config.global_max_active,
      },
    ]);
  });

  test("the capacity sweep over real Redis reports an active membership whose payload is gone", async () => {
    const warnings: Warning[] = [];
    const queue = createQueueManager(redis, config, { logger: capturingLogger(warnings) });
    await redis.sadd("queue:active_set", "evicted-job", "second-evicted-job");

    const stats = await queue.getStats();

    expect(stats.active_count).toBe(0);
    expect(payloadEvents(warnings)).toEqual([
      {
        event: "queue_job_payload_missing",
        queue_state: "active",
        detection_path: "active_prune",
        pruned_count: 2,
        replacement_accepted: false,
      },
    ]);
    expect(await redis.smembers("queue:active_set")).toEqual([]);
  });

  test("a healthy enqueue and dequeue over real Redis stays silent", async () => {
    const warnings: Warning[] = [];
    const queue = createQueueManager(redis, config, { logger: capturingLogger(warnings) });

    await queue.enqueue(createJob({ id: "job-1" }));
    expect((await queue.dequeue())?.id).toBe("job-1");

    expect(payloadEvents(warnings)).toEqual([]);
  });
});
