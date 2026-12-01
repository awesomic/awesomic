/**
 * Health check service.
 * Checks PostgreSQL, Redis, and queue status to determine overall system health.
 *
 * - "healthy" = all services up
 * - "degraded" = non-critical service (Redis/queue) is down
 * - "unhealthy" = critical service (PostgreSQL) is down
 */

import type Redis from "ioredis";
import type { PgPool } from "@/db/pool.ts";
import type { QueueManager } from "@/queue/index.ts";

/** Status of an individual service. */
export interface ServiceHealth {
  status: "up" | "down";
  latency_ms: number;
  last_check: string;
}

/** Overall health check result. */
export interface HealthCheckResult {
  status: "healthy" | "degraded" | "unhealthy";
  services: {
    postgres: ServiceHealth;
    redis: ServiceHealth;
    queue: ServiceHealth;
  };
  uptime_seconds: number;
  timestamp: string;
}

const processStartTime = Date.now();

/**
 * Check PostgreSQL health by executing SELECT 1.
 */
async function checkPostgres(pool: PgPool): Promise<ServiceHealth> {
  const start = Date.now();
  const checkTime = new Date().toISOString();

  try {
    const client = await pool.connect();
    try {
      await client.query("SELECT 1");
      return {
        status: "up",
        latency_ms: Date.now() - start,
        last_check: checkTime,
      };
    } finally {
      client.release();
    }
  } catch {
    return {
      status: "down",
      latency_ms: Date.now() - start,
      last_check: checkTime,
    };
  }
}

/**
 * Check Redis health by sending PING.
 */
async function checkRedis(redis: Redis): Promise<ServiceHealth> {
  const start = Date.now();
  const checkTime = new Date().toISOString();

  try {
    const result = await redis.ping();
    if (result === "PONG") {
      return {
        status: "up",
        latency_ms: Date.now() - start,
        last_check: checkTime,
      };
    }
    return {
      status: "down",
      latency_ms: Date.now() - start,
      last_check: checkTime,
    };
  } catch {
    return {
      status: "down",
      latency_ms: Date.now() - start,
      last_check: checkTime,
    };
  }
}

/**
 * Check queue health by fetching stats.
 * If no queue manager is provided, reports as "up" with 0 latency (not applicable).
 */
async function checkQueue(queueManager?: QueueManager): Promise<ServiceHealth> {
  const start = Date.now();
  const checkTime = new Date().toISOString();

  if (!queueManager) {
    return {
      status: "up",
      latency_ms: 0,
      last_check: checkTime,
    };
  }

  try {
    await queueManager.getStats();
    return {
      status: "up",
      latency_ms: Date.now() - start,
      last_check: checkTime,
    };
  } catch {
    return {
      status: "down",
      latency_ms: Date.now() - start,
      last_check: checkTime,
    };
  }
}

/**
 * Determine overall status from individual service states.
 *
 * - PostgreSQL is critical: if down -> "unhealthy"
 * - Redis and queue are non-critical: if down -> "degraded"
 * - All up -> "healthy"
 */
function computeOverallStatus(
  postgres: ServiceHealth,
  redis: ServiceHealth,
  queue: ServiceHealth,
): "healthy" | "degraded" | "unhealthy" {
  if (postgres.status === "down") {
    return "unhealthy";
  }
  if (redis.status === "down" || queue.status === "down") {
    return "degraded";
  }
  return "healthy";
}

/**
 * Run all health checks and return combined result.
 *
 * @param pool - PostgreSQL connection pool
 * @param redis - Redis client
 * @param queueManager - Optional queue manager for queue health checks
 */
export async function checkHealth(pool: PgPool, redis: Redis, queueManager?: QueueManager): Promise<HealthCheckResult> {
  const [postgres, redisHealth, queue] = await Promise.all([
    checkPostgres(pool),
    checkRedis(redis),
    checkQueue(queueManager),
  ]);

  const status = computeOverallStatus(postgres, redisHealth, queue);
  const uptimeSeconds = Math.floor((Date.now() - processStartTime) / 1000);

  return {
    status,
    services: {
      postgres,
      redis: redisHealth,
      queue,
    },
    uptime_seconds: uptimeSeconds,
    timestamp: new Date().toISOString(),
  };
}
