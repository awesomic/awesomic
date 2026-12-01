/**
 * Several worker processes share one Redis queue. `queue-manager.test.ts`
 * proves this against MockRedis, which reimplements the claim Lua in
 * TypeScript; this case runs the shipped Lua on a real Redis so the shared
 * cap is proven where it is enforced.
 *
 * Isolated on logical DB 14 and cleaned key-by-key, so a developer's live
 * queue on DB 0 is never touched.
 */

import { afterAll, beforeEach, expect, test } from "bun:test";
import Redis from "ioredis";
import { isRedisReachable } from "@/__tests__/setup.ts";
import { deriveQueueGlobalMaxActive } from "@/shared/config.ts";
import { createQueueManager } from "../queue-manager.ts";
import type { QueueJob } from "../types.ts";
import { resetQueueKeys } from "./reset-queue-keys.ts";

const ISOLATED_DB = 14;
const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  lazyConnect: true,
  maxRetriesPerRequest: 1,
  db: ISOLATED_DB,
});

afterAll(() => redis.disconnect());

const testRedis = (await isRedisReachable()) ? test : test.skip;

beforeEach(async () => {
  if (redis.status === "wait") await redis.connect();
  await resetQueueKeys(redis);
});

testRedis("three workers on one real Redis claim at most the derived cap together", async () => {
  const workerConcurrency = 2;
  const workerReplicas = 3;
  const config = {
    global_max_active: deriveQueueGlobalMaxActive(workerConcurrency, workerReplicas),
    poll_interval_ms: 100,
  };
  // Each "process" gets its own connection, as separate containers would.
  const connections = Array.from({ length: workerReplicas }, () => redis.duplicate());
  try {
    const workers = connections.map((connection) => createQueueManager(connection, config));
    for (let i = 0; i < 10; i++) {
      const job: QueueJob = {
        id: `job-${i}`,
        run_id: `run-${i}`,
        session_key: `session-${i}`,
        priority: "normal",
        payload: { kind: "agent_turn" },
        created_at: new Date(1000 + i),
      };
      await workers[0]?.enqueue(job);
    }

    // Every worker runs twice its consumer loops at once, so demand exceeds the cap.
    const claims = await Promise.all(
      workers.flatMap((worker) => Array.from({ length: workerConcurrency * 2 }, () => worker.dequeue())),
    );

    expect(claims.filter((job) => job !== null)).toHaveLength(6);
    expect(await redis.scard("queue:active_set")).toBe(6);
  } finally {
    for (const connection of connections) connection.disconnect();
  }
});
