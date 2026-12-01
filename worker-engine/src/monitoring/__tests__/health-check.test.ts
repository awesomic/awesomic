/**
 * Tests for health-check service.
 * Mocks PG pool, Redis client, and queue manager to test
 * healthy, degraded, and unhealthy states.
 */

import { describe, expect, test } from "bun:test";
import type Redis from "ioredis";
import type { PgPool } from "@/db/pool.ts";
import type { QueueManager } from "@/queue/index.ts";
import type { QueueStats } from "@/queue/types.ts";
import { checkHealth } from "../health-check.ts";

// --- Mock factories ---

interface MockPgClient {
  query: (sql: string) => Promise<{ rows: Array<Record<string, string>> }>;
  release: () => void;
}

function createMockPool(opts: { healthy: boolean }): PgPool {
  const mockClient: MockPgClient = {
    query: async () => {
      if (!opts.healthy) {
        throw new Error("PG connection failed");
      }
      return { rows: [{ "?column?": "1" }] };
    },
    release: () => {},
  };

  return {
    connect: async () => {
      if (!opts.healthy) {
        throw new Error("PG connection failed");
      }
      return mockClient;
    },
  } as unknown as PgPool;
}

function createMockRedis(opts: { healthy: boolean }): Redis {
  return {
    ping: async () => {
      if (!opts.healthy) {
        throw new Error("Redis connection failed");
      }
      return "PONG";
    },
  } as unknown as Redis;
}

function createMockQueueManager(opts: { healthy: boolean }): QueueManager {
  const stats: QueueStats = {
    depth: 0,
    active_count: 0,
    p95_latency_ms: 0,
    lanes: {},
  };

  return {
    enqueue: async () => {},
    dequeue: async () => null,
    ack: async () => {},
    nack: async () => {},
    defer: async () => {},
    getStats: async () => {
      if (!opts.healthy) {
        throw new Error("Queue error");
      }
      return stats;
    },
    getRemainingCapacity: async () => 4,
    recoverStaleEntries: async () => 0,
  };
}

// --- Tests ---

describe("checkHealth", () => {
  describe("all services healthy", () => {
    test("returns 'healthy' status when all services are up", async () => {
      const pool = createMockPool({ healthy: true });
      const redis = createMockRedis({ healthy: true });
      const queue = createMockQueueManager({ healthy: true });

      const result = await checkHealth(pool, redis, queue);

      expect(result.status).toBe("healthy");
      expect(result.services.postgres.status).toBe("up");
      expect(result.services.redis.status).toBe("up");
      expect(result.services.queue.status).toBe("up");
      expect(typeof result.uptime_seconds).toBe("number");
      expect(result.uptime_seconds).toBeGreaterThanOrEqual(0);
      expect(typeof result.timestamp).toBe("string");
    });

    test("returns latency_ms >= 0 for each service", async () => {
      const pool = createMockPool({ healthy: true });
      const redis = createMockRedis({ healthy: true });
      const queue = createMockQueueManager({ healthy: true });

      const result = await checkHealth(pool, redis, queue);

      expect(result.services.postgres.latency_ms).toBeGreaterThanOrEqual(0);
      expect(result.services.redis.latency_ms).toBeGreaterThanOrEqual(0);
      expect(result.services.queue.latency_ms).toBeGreaterThanOrEqual(0);
    });

    test("returns last_check as ISO string for each service", async () => {
      const pool = createMockPool({ healthy: true });
      const redis = createMockRedis({ healthy: true });

      const result = await checkHealth(pool, redis);

      const pgCheck = new Date(result.services.postgres.last_check);
      const redisCheck = new Date(result.services.redis.last_check);

      expect(pgCheck.getTime()).not.toBeNaN();
      expect(redisCheck.getTime()).not.toBeNaN();
    });
  });

  describe("degraded state", () => {
    test("returns 'degraded' when Redis is down", async () => {
      const pool = createMockPool({ healthy: true });
      const redis = createMockRedis({ healthy: false });
      const queue = createMockQueueManager({ healthy: true });

      const result = await checkHealth(pool, redis, queue);

      expect(result.status).toBe("degraded");
      expect(result.services.postgres.status).toBe("up");
      expect(result.services.redis.status).toBe("down");
      expect(result.services.queue.status).toBe("up");
    });

    test("returns 'degraded' when queue is down", async () => {
      const pool = createMockPool({ healthy: true });
      const redis = createMockRedis({ healthy: true });
      const queue = createMockQueueManager({ healthy: false });

      const result = await checkHealth(pool, redis, queue);

      expect(result.status).toBe("degraded");
      expect(result.services.postgres.status).toBe("up");
      expect(result.services.redis.status).toBe("up");
      expect(result.services.queue.status).toBe("down");
    });

    test("returns 'degraded' when both Redis and queue are down", async () => {
      const pool = createMockPool({ healthy: true });
      const redis = createMockRedis({ healthy: false });
      const queue = createMockQueueManager({ healthy: false });

      const result = await checkHealth(pool, redis, queue);

      expect(result.status).toBe("degraded");
      expect(result.services.redis.status).toBe("down");
      expect(result.services.queue.status).toBe("down");
    });
  });

  describe("unhealthy state", () => {
    test("returns 'unhealthy' when PostgreSQL is down", async () => {
      const pool = createMockPool({ healthy: false });
      const redis = createMockRedis({ healthy: true });
      const queue = createMockQueueManager({ healthy: true });

      const result = await checkHealth(pool, redis, queue);

      expect(result.status).toBe("unhealthy");
      expect(result.services.postgres.status).toBe("down");
      expect(result.services.redis.status).toBe("up");
      expect(result.services.queue.status).toBe("up");
    });

    test("returns 'unhealthy' when PG is down even if Redis also down", async () => {
      const pool = createMockPool({ healthy: false });
      const redis = createMockRedis({ healthy: false });
      const queue = createMockQueueManager({ healthy: true });

      const result = await checkHealth(pool, redis, queue);

      expect(result.status).toBe("unhealthy");
      expect(result.services.postgres.status).toBe("down");
      expect(result.services.redis.status).toBe("down");
    });

    test("returns 'unhealthy' when all services are down", async () => {
      const pool = createMockPool({ healthy: false });
      const redis = createMockRedis({ healthy: false });
      const queue = createMockQueueManager({ healthy: false });

      const result = await checkHealth(pool, redis, queue);

      expect(result.status).toBe("unhealthy");
      expect(result.services.postgres.status).toBe("down");
      expect(result.services.redis.status).toBe("down");
      expect(result.services.queue.status).toBe("down");
    });
  });

  describe("no queue manager", () => {
    test("queue reports 'up' when no queue manager provided", async () => {
      const pool = createMockPool({ healthy: true });
      const redis = createMockRedis({ healthy: true });

      const result = await checkHealth(pool, redis);

      expect(result.status).toBe("healthy");
      expect(result.services.queue.status).toBe("up");
      expect(result.services.queue.latency_ms).toBe(0);
    });
  });
});
