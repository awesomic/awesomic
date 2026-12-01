/**
 * Poll-loop claim invariant, shared by every worker that polls the shared pool.
 *
 * A claim that waits on a saturated pool outlives the poll interval. Without a
 * single-flight guard each tick enqueues another pool waiter, so the workers
 * deepen the very contention that slowed their own claim — the shape behind the
 * production pg-pool "timeout exceeded when trying to connect" burst.
 */

import { describe, expect, test } from "bun:test";
import type Redis from "ioredis";
import type { PgPool } from "@/db/pool.ts";
import { startCrawlWorker } from "../crawl-worker.ts";
import { startVideoGenerationWorker } from "../video-generation-worker.ts";

const POLL_INTERVAL_MS = 5;
const TICKS_TO_OBSERVE = 10;

/** A pool whose claim never resolves — stands in for an exhausted checkout queue. */
function stalledPool(): { pool: PgPool; queryCount: () => number } {
  let queries = 0;
  const pool = {
    query: () => {
      queries += 1;
      return new Promise(() => {});
    },
  } as unknown as PgPool;
  return { pool, queryCount: () => queries };
}

const redisStub = {} as unknown as Redis;

async function observeTicks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS * TICKS_TO_OBSERVE + POLL_INTERVAL_MS));
}

describe("poll-loop claim single flight", () => {
  test("crawl worker issues one claim while the pool is stalled", async () => {
    const { pool, queryCount } = stalledPool();
    const worker = startCrawlWorker({ pool, redis: redisStub, pollIntervalMs: POLL_INTERVAL_MS });

    await observeTicks();
    const claims = queryCount();
    void worker.shutdown();

    expect(claims).toBe(1);
  });

  test("video generation worker issues one claim while the pool is stalled", async () => {
    const { pool, queryCount } = stalledPool();
    const worker = startVideoGenerationWorker({
      pool,
      redis: redisStub,
      openrouterApiKey: "test-key",
      imageGenModel: "test/image",
      videoGenModel: "test/video",
      pollIntervalMs: POLL_INTERVAL_MS,
      driver: { kind: "local" } as never,
    });

    await observeTicks();
    // The cleanup drain shares the stalled pool and has its own single flight,
    // so the worker may hold at most one claim plus one cleanup query.
    const claims = queryCount();
    void worker.shutdown();

    expect(claims).toBeLessThanOrEqual(2);
  });
});
