/**
 * GET /metrics — Run counts, step durations, queue depth, session info, cost breakdown,
 * and the last minute of worker runtime metrics.
 */

import type Redis from "ioredis";
import { getProviderAuthMetrics, type ProviderAuthMetricsSnapshot } from "@/agent/provider-auth/metrics.ts";
import type { PgPool } from "@/db/pool.ts";
import type { CostAggregator, CostBreakdown } from "@/monitoring/cost-aggregator.ts";
import { getLatestRuntimeMetrics, type RuntimeMetricsSnapshot } from "@/runtime/runtime-metrics.ts";

interface MetricsResponse {
  active_runs: number;
  total_runs: number;
  runs_by_status: Record<string, number>;
  avg_step_duration_ms: number | null;
  queue_depth: number;
  active_sessions: number;
  cost?: CostBreakdown;
  quality_fast_path_hits?: number;
  provider_auth: ProviderAuthMetricsSnapshot;
  /** Last full minute of event-loop lag, route latency, pool and Redis; null until the first minute closes. */
  runtime: RuntimeMetricsSnapshot | null;
  timestamp: string;
}

export function createMetricsHandler(pool: PgPool, redis?: Redis, costAggregator?: CostAggregator) {
  return async function handleMetrics(): Promise<Response> {
    // Run all queries in parallel
    const [activeRunsResult, totalRunsResult, statusResult, durationResult, sessionsResult, queueDepth] =
      await Promise.all([
        pool.query<{ count: string }>(`SELECT COUNT(*) as count FROM runs WHERE status NOT IN ('completed', 'failed')`),
        pool.query<{ count: string }>(`SELECT COUNT(*) as count FROM runs`),
        pool.query<{ status: string; count: string }>(`SELECT status, COUNT(*) as count FROM runs GROUP BY status`),
        pool.query<{ avg_ms: string | null }>(
          `SELECT ROUND(AVG(EXTRACT(EPOCH FROM (ended_at - started_at)) * 1000))::text as avg_ms
           FROM steps WHERE started_at IS NOT NULL AND ended_at IS NOT NULL`,
        ),
        pool.query<{ count: string }>(`SELECT COUNT(*) as count FROM legacy_agent_sessions WHERE status = 'running'`),
        redis ? redis.scard("lane:global:active_set").catch(() => 0) : Promise.resolve(0),
      ]);

    const activeRuns = parseInt(activeRunsResult.rows[0]?.count ?? "0", 10);
    const totalRuns = parseInt(totalRunsResult.rows[0]?.count ?? "0", 10);

    const runsByStatus: Record<string, number> = {};
    for (const row of statusResult.rows) {
      runsByStatus[row.status] = parseInt(row.count, 10);
    }

    const avgRaw = durationResult.rows[0]?.avg_ms;
    const avgStepDurationMs = avgRaw ? parseInt(avgRaw, 10) : null;

    const activeSessions = parseInt(sessionsResult.rows[0]?.count ?? "0", 10);

    const metrics: MetricsResponse = {
      active_runs: activeRuns,
      total_runs: totalRuns,
      runs_by_status: runsByStatus,
      avg_step_duration_ms: avgStepDurationMs,
      queue_depth: typeof queueDepth === "number" ? queueDepth : 0,
      active_sessions: activeSessions,
      ...(costAggregator ? { cost: costAggregator.getCostBreakdown() } : {}),
      ...(costAggregator ? { quality_fast_path_hits: costAggregator.getQualityFastPathHits() } : {}),
      provider_auth: getProviderAuthMetrics(),
      runtime: getLatestRuntimeMetrics(),
      timestamp: new Date().toISOString(),
    };

    return new Response(JSON.stringify(metrics), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
}
