/**
 * Tests for HC-001 (/ready), HC-002 (/metrics response shape),
 * and HC-003 (structured logger withContext).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type Redis from "ioredis";
import { createReadyHandler } from "@/api/routes/health.ts";
import type { PgPool } from "@/db/pool.ts";
import type { QueueManager } from "@/queue/index.ts";
import type { QueueStats } from "@/queue/types.ts";
import { createLogger, overrideLogLevelForTest } from "@/shared/logger.ts";
import { checkHealth } from "../health-check.ts";

// --- Mock factories (reused from health-check.test.ts) ---

function createMockPool(opts: { healthy: boolean }): PgPool {
  const mockClient = {
    query: async () => {
      if (!opts.healthy) throw new Error("PG connection failed");
      return { rows: [{ "?column?": "1" }] };
    },
    release: () => {},
  };

  return {
    connect: async () => {
      if (!opts.healthy) throw new Error("PG connection failed");
      return mockClient;
    },
  } as unknown as PgPool;
}

function createMockRedis(opts: { healthy: boolean }): Redis {
  return {
    ping: async () => {
      if (!opts.healthy) throw new Error("Redis connection failed");
      return "PONG";
    },
  } as unknown as Redis;
}

function createMockQueueManager(opts: { healthy: boolean }): QueueManager {
  const stats: QueueStats = { depth: 0, active_count: 0, p95_latency_ms: 0, lanes: {} };
  return {
    enqueue: async () => {},
    dequeue: async () => null,
    ack: async () => {},
    nack: async () => {},
    defer: async () => {},
    getStats: async () => {
      if (!opts.healthy) throw new Error("Queue error");
      return stats;
    },
    getRemainingCapacity: async () => 4,
    recoverStaleEntries: async () => 0,
  };
}

// --- HC-001: /ready logic via checkHealth ---

describe("/ready readiness probe", () => {
  test("returns healthy when all services up", async () => {
    const result = await checkHealth(
      createMockPool({ healthy: true }),
      createMockRedis({ healthy: true }),
      createMockQueueManager({ healthy: true }),
    );
    expect(result.status).toBe("healthy");
  });

  test("returns degraded (not ready) when Redis is down", async () => {
    const result = await checkHealth(
      createMockPool({ healthy: true }),
      createMockRedis({ healthy: false }),
      createMockQueueManager({ healthy: true }),
    );
    expect(result.status).toBe("degraded");
    expect(result.services.redis.status).toBe("down");
  });

  test("returns unhealthy (not ready) when PG is down", async () => {
    const result = await checkHealth(
      createMockPool({ healthy: false }),
      createMockRedis({ healthy: true }),
      createMockQueueManager({ healthy: true }),
    );
    expect(result.status).toBe("unhealthy");
    expect(result.services.postgres.status).toBe("down");
  });

  test("keeps runtime admission closed even when service health is healthy", async () => {
    let admitted = false;
    const handler = createReadyHandler(
      createMockPool({ healthy: true }),
      createMockRedis({ healthy: true }),
      createMockQueueManager({ healthy: true }),
      () => admitted,
    );
    const blocked = await handler();
    expect(blocked.status).toBe(503);
    expect((await blocked.json()) as Record<string, unknown>).toMatchObject({
      ready: false,
      reason: "runtime admission pending",
    });

    admitted = true;
    const ready = await handler();
    expect(ready.status).toBe(200);
    expect((await ready.json()) as Record<string, unknown>).toMatchObject({ ready: true, status: "healthy" });
  });
});

// --- HC-002: /metrics response shape ---

describe("/metrics response shape", () => {
  test("metrics handler returns expected keys", async () => {
    // Import the handler factory
    const { createMetricsHandler } = await import("@/api/routes/metrics.ts");

    // Create a mock pool that returns canned query results
    const mockPool = {
      query: async (sql: string) => {
        if (sql.includes("NOT IN")) return { rows: [{ count: "2" }] };
        if (sql.includes("COUNT(*) as count FROM runs") && !sql.includes("GROUP BY"))
          return { rows: [{ count: "10" }] };
        if (sql.includes("GROUP BY status"))
          return {
            rows: [
              { status: "completed", count: "7" },
              { status: "running", count: "2" },
            ],
          };
        if (sql.includes("AVG")) return { rows: [{ avg_ms: "1500" }] };
        if (sql.includes("legacy_agent_sessions")) return { rows: [{ count: "1" }] };
        return { rows: [] };
      },
      connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
    } as unknown as PgPool;

    const mockRedis = {
      scard: async () => 3,
    } as unknown as Redis;

    const handler = createMetricsHandler(mockPool, mockRedis);
    const response = await handler();
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toHaveProperty("active_runs");
    expect(body).toHaveProperty("total_runs");
    expect(body).toHaveProperty("runs_by_status");
    expect(body).toHaveProperty("avg_step_duration_ms");
    expect(body).toHaveProperty("queue_depth");
    expect(body).toHaveProperty("active_sessions");
    expect(body).toHaveProperty("timestamp");
    // Last minute of loop lag / route latency / pool / Redis; null until the first window closes.
    expect(body).toHaveProperty("runtime");

    expect(body.active_runs).toBe(2);
    expect(body.total_runs).toBe(10);
    expect(body.avg_step_duration_ms).toBe(1500);
    expect(body.queue_depth).toBe(3);
    expect(body.active_sessions).toBe(1);
  });

  test("metrics handler works without redis (queue_depth = 0)", async () => {
    const { createMetricsHandler } = await import("@/api/routes/metrics.ts");

    const mockPool = {
      query: async () => ({ rows: [{ count: "0" }] }),
      connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
    } as unknown as PgPool;

    const handler = createMetricsHandler(mockPool);
    const response = await handler();
    const body = (await response.json()) as Record<string, unknown>;

    expect(body.queue_depth).toBe(0);
  });
});

// --- HC-003: Structured logging with context ---

describe("structured logger withContext", () => {
  let restoreLogLevel: () => void;
  beforeEach(() => {
    restoreLogLevel = overrideLogLevelForTest("info");
  });
  afterEach(() => restoreLogLevel());

  test("withContext includes run_id in output", () => {
    const lines: string[] = [];
    const origWrite = process.stdout.write;
    // Capture stdout
    process.stdout.write = ((data: string) => {
      lines.push(data);
      return true;
    }) as typeof process.stdout.write;

    try {
      const logger = createLogger("test-component");
      const ctxLogger = logger.withContext({ run_id: "abc-123", step_id: "step-1" });
      ctxLogger.info("test message", { extra_field: 42 });
    } finally {
      process.stdout.write = origWrite;
    }

    expect(lines.length).toBe(1);
    const line = lines[0];
    expect(line).toBeDefined();
    if (!line) throw new Error("expected one log line");
    const entry = JSON.parse(line.trim());
    expect(entry.component).toBe("test-component");
    expect(entry.run_id).toBe("abc-123");
    expect(entry.step_id).toBe("step-1");
    expect(entry.msg).toBe("test message");
    expect(entry.extra_field).toBe(42);
    expect(entry.level).toBe("info");
  });

  test("child logger inherits context", () => {
    const lines: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = ((data: string) => {
      lines.push(data);
      return true;
    }) as typeof process.stdout.write;

    try {
      const logger = createLogger("parent").withContext({ run_id: "r-1" });
      const child = logger.child("child-comp");
      child.info("from child");
    } finally {
      process.stdout.write = origWrite;
    }

    const line = lines[0];
    expect(line).toBeDefined();
    if (!line) throw new Error("expected one log line");
    const entry = JSON.parse(line.trim());
    expect(entry.component).toBe("parent:child-comp");
    expect(entry.run_id).toBe("r-1");
  });
});
