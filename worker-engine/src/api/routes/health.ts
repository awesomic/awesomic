/**
 * GET /health — Liveness check (is the process running?).
 * GET /ready  — Readiness check (can the process accept work?).
 *
 * /health is lightweight (PG + Redis ping) and reports `version`, the root `VERSION` file
 * (the same value as `worker.started{version}`; the updater and Settings → Awesomic read it).
 * It answers 503 once the process is shutting down, so the proxy sends new requests to the
 * other worker slot while this one finishes its running replies (see scripts/worker-handover.sh).
 * /ready reuses the full checkHealth() from monitoring/health-check.ts
 * and only returns 200 when status === "healthy".
 */

import type Redis from "ioredis";
import type { PgPool } from "@/db/pool.ts";
import { checkHealth as checkDbHealth } from "@/db/pool.ts";
import { checkHealth as checkFullHealth } from "@/monitoring/health-check.ts";
import type { QueueManager } from "@/queue/index.ts";
import { readAppVersion } from "@/shared/app-version.ts";

async function checkRedisHealth(redis: Redis): Promise<boolean> {
  try {
    const result = await redis.ping();
    return result === "PONG";
  } catch {
    return false;
  }
}

export function createHealthHandler(redis: Redis, isShuttingDown: () => boolean = () => false) {
  const version = readAppVersion();
  return async function handleHealth(): Promise<Response> {
    if (isShuttingDown()) {
      return new Response(JSON.stringify({ status: "shutting_down", timestamp: new Date().toISOString() }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    }
    const dbOk = await checkDbHealth();
    const redisOk = await checkRedisHealth(redis);

    const allHealthy = dbOk && redisOk;
    const statusCode = allHealthy ? 200 : 503;

    return new Response(
      JSON.stringify({
        status: allHealthy ? "healthy" : "unhealthy",
        services: {
          database: dbOk ? "connected" : "disconnected",
          redis: redisOk ? "connected" : "disconnected",
        },
        timestamp: new Date().toISOString(),
        version,
      }),
      {
        status: statusCode,
        headers: { "Content-Type": "application/json" },
      },
    );
  };
}

export function createReadyHandler(
  pool: PgPool,
  redis: Redis,
  queueManager?: QueueManager,
  runtimeAdmissionReady: () => boolean = () => true,
) {
  return async function handleReady(): Promise<Response> {
    const result = await checkFullHealth(pool, redis, queueManager);
    const runtimeReady = runtimeAdmissionReady();
    const ready = result.status === "healthy" && runtimeReady;

    return new Response(
      JSON.stringify({
        ready,
        status: result.status,
        ...(ready ? {} : { reason: runtimeReady ? buildReason(result) : "runtime admission pending" }),
        timestamp: result.timestamp,
      }),
      {
        status: ready ? 200 : 503,
        headers: { "Content-Type": "application/json" },
      },
    );
  };
}

function buildReason(result: Awaited<ReturnType<typeof checkFullHealth>>): string {
  const down: string[] = [];
  if (result.services.postgres.status === "down") down.push("postgres");
  if (result.services.redis.status === "down") down.push("redis");
  if (result.services.queue.status === "down") down.push("queue");
  return `services down: ${down.join(", ")}`;
}
