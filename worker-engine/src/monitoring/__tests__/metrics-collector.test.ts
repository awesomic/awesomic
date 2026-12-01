/**
 * Tests for metrics-collector service.
 * Uses a mock PG pool to simulate database queries.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import type { QueueManager } from "@/queue/index.ts";
import type { QueueStats } from "@/queue/types.ts";
import type { CostAggregator } from "../cost-aggregator.ts";
import { createCostAggregator } from "../cost-aggregator.ts";
import { getMetrics } from "../metrics-collector.ts";

// --- Mock pool factory ---

interface QueryResult<T> {
  rows: T[];
}

type QueryHandler = (sql: string) => QueryResult<Record<string, string>>;

function createMockPool(queryHandler: QueryHandler): PgPool {
  return {
    query: async <T>(sql: string): Promise<QueryResult<T>> => {
      return queryHandler(sql) as unknown as QueryResult<T>;
    },
  } as unknown as PgPool;
}

function createMockQueueManager(stats: QueueStats): QueueManager {
  return {
    enqueue: async () => {},
    dequeue: async () => null,
    ack: async () => {},
    nack: async () => {},
    defer: async () => {},
    getStats: async () => stats,
    getRemainingCapacity: async () => 4,
    recoverStaleEntries: async () => 0,
  };
}

// --- Tests ---

describe("getMetrics", () => {
  let costAggregator: CostAggregator;

  beforeEach(() => {
    costAggregator = createCostAggregator();
  });

  test("collects run metrics from PG", async () => {
    const pool = createMockPool((sql) => {
      if (sql.includes("FROM runs")) {
        return {
          rows: [
            { status: "running", count: "3" },
            { status: "completed", count: "10" },
            { status: "failed", count: "2" },
            { status: "queued", count: "1" },
          ],
        };
      }
      if (sql.includes("FROM legacy_agent_sessions")) {
        return { rows: [] };
      }
      return { rows: [] };
    });

    const result = await getMetrics(pool, undefined, costAggregator);

    expect(result.runs.active).toBe(4); // running(3) + queued(1)
    expect(result.runs.completed).toBe(10);
    expect(result.runs.failed).toBe(2);
    expect(result.runs.total).toBe(16);
  });

  test("collects session metrics from PG", async () => {
    const pool = createMockPool((sql) => {
      if (sql.includes("FROM runs")) {
        return { rows: [] };
      }
      if (sql.includes("FROM legacy_agent_sessions")) {
        return {
          rows: [
            { status: "running", count: "5" },
            { status: "idle", count: "2" },
            { status: "dead", count: "3" },
            { status: "error", count: "1" },
          ],
        };
      }
      return { rows: [] };
    });

    const result = await getMetrics(pool, undefined, costAggregator);

    expect(result.sessions.active).toBe(7); // running(5) + idle(2)
    expect(result.sessions.dead).toBe(3);
  });

  test("collects queue metrics from queue manager", async () => {
    const pool = createMockPool(() => ({ rows: [] }));
    const queueManager = createMockQueueManager({
      depth: 5,
      active_count: 3,
      p95_latency_ms: 200,
      lanes: {
        "session:abc": { depth: 2, active: 1, p95_wait_ms: 150 },
        "session:def": { depth: 3, active: 1, p95_wait_ms: 250 },
      },
    });

    const result = await getMetrics(pool, queueManager, costAggregator);

    expect(result.queue.depth).toBe(5);
    expect(result.queue.active_workers).toBe(3);
    expect(result.queue.p95_wait_ms).toBe(250); // max across lanes
  });

  test("returns zero queue metrics when no queue manager", async () => {
    const pool = createMockPool(() => ({ rows: [] }));

    const result = await getMetrics(pool, undefined, costAggregator);

    expect(result.queue.depth).toBe(0);
    expect(result.queue.active_workers).toBe(0);
    expect(result.queue.p95_wait_ms).toBe(0);
  });

  test("includes cost breakdown", async () => {
    const pool = createMockPool(() => ({ rows: [] }));

    costAggregator.recordTokenUsage("run-1", "claude-sonnet-4-6", 1_000_000, 500_000);
    costAggregator.recordImageGenCost("run-1", "gemini", 0.01);

    const result = await getMetrics(pool, undefined, costAggregator);

    // Token cost: (1M/1M * $3) + (500K/1M * $15) = $3 + $7.5 = $10.5
    expect(result.cost.breakdown.claude_tokens.cost_usd).toBe(10.5);
    expect(result.cost.breakdown.claude_tokens.calls).toBe(1);
    expect(result.cost.breakdown.image_gen.count).toBe(1);
    expect(result.cost.breakdown.image_gen.cost_usd).toBe(0.01);
    expect(result.cost.total_usd).toBe(10.51);
  });

  test("returns zero cost when no cost aggregator", async () => {
    const pool = createMockPool(() => ({ rows: [] }));

    const result = await getMetrics(pool);

    expect(result.cost.total_usd).toBe(0);
    expect(result.cost.breakdown.claude_tokens.calls).toBe(0);
    expect(result.cost.breakdown.image_gen.count).toBe(0);
  });

  test("returns valid timestamp", async () => {
    const pool = createMockPool(() => ({ rows: [] }));

    const result = await getMetrics(pool, undefined, costAggregator);

    const ts = new Date(result.timestamp);
    expect(ts.getTime()).not.toBeNaN();
  });

  test("handles empty database gracefully", async () => {
    const pool = createMockPool(() => ({ rows: [] }));

    const result = await getMetrics(pool, undefined, costAggregator);

    expect(result.runs.active).toBe(0);
    expect(result.runs.completed).toBe(0);
    expect(result.runs.failed).toBe(0);
    expect(result.runs.total).toBe(0);
    expect(result.sessions.active).toBe(0);
    expect(result.sessions.dead).toBe(0);
  });

  test("handles queue manager failure gracefully", async () => {
    const pool = createMockPool(() => ({ rows: [] }));
    const failingQueue: QueueManager = {
      enqueue: async () => {},
      dequeue: async () => null,
      ack: async () => {},
      nack: async () => {},
      defer: async () => {},
      getStats: async () => {
        throw new Error("Queue connection lost");
      },
      getRemainingCapacity: async () => 0,
      recoverStaleEntries: async () => 0,
    };

    const result = await getMetrics(pool, failingQueue, costAggregator);

    // Should not throw, returns zeroed queue metrics
    expect(result.queue.depth).toBe(0);
    expect(result.queue.active_workers).toBe(0);
    expect(result.queue.p95_wait_ms).toBe(0);
  });
});
