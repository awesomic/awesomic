/**
 * Metrics collector service.
 * Queries PostgreSQL for run/session counts and aggregates queue + cost data.
 * Used by the GET /metrics endpoint.
 */

import type { PgPool } from "@/db/pool.ts";
import type { QueueManager } from "@/queue/index.ts";
import { getSandboxMetrics, type SandboxMetricsSnapshot } from "@/sandbox/metrics.ts";
import { RUN_STATUS } from "@/shared/index.ts";
import { STEP_STATUS } from "@/shared/message-status.ts";
import type { CostAggregator, CostBreakdown } from "./cost-aggregator.ts";

/** Queue metrics subset. */
export interface QueueMetrics {
  depth: number;
  active_workers: number;
  p95_wait_ms: number;
}

/** Session metrics subset. */
export interface SessionMetrics {
  active: number;
  dead: number;
}

/** Run metrics subset. */
export interface RunMetrics {
  active: number;
  completed: number;
  failed: number;
  total: number;
}

/** Full metrics response. */
export interface MetricsResult {
  runs: RunMetrics;
  queue: QueueMetrics;
  cost: {
    total_usd: number;
    breakdown: CostBreakdown;
  };
  sessions: SessionMetrics;
  /** Sandbox runtime operational counters (acquire/teardown/broker health). */
  sandbox: SandboxMetricsSnapshot;
  timestamp: string;
}

/**
 * Query run metrics from PostgreSQL.
 */
async function collectRunMetrics(pool: PgPool): Promise<RunMetrics> {
  const statusResult = await pool.query<{ status: string; count: string }>(
    `SELECT status, COUNT(*) as count FROM runs GROUP BY status`,
  );

  let active = 0;
  let completed = 0;
  let failed = 0;
  let total = 0;

  for (const row of statusResult.rows) {
    const count = parseInt(row.count, 10);
    total += count;

    if (row.status === RUN_STATUS.COMPLETED) {
      completed = count;
    } else if (row.status === RUN_STATUS.FAILED) {
      failed = count;
    } else {
      active += count;
    }
  }

  return { active, completed, failed, total };
}

/**
 * Query session metrics from PostgreSQL.
 */
async function collectSessionMetrics(pool: PgPool): Promise<SessionMetrics> {
  const result = await pool.query<{ status: string; count: string }>(
    `SELECT status, COUNT(*) as count FROM legacy_agent_sessions GROUP BY status`,
  );

  let active = 0;
  let dead = 0;

  for (const row of result.rows) {
    const count = parseInt(row.count, 10);
    if (row.status === STEP_STATUS.RUNNING || row.status === "idle") {
      active += count;
    } else if (row.status === "dead") {
      dead += count;
    }
  }

  return { active, dead };
}

/**
 * Collect queue metrics from the queue manager.
 * Returns zeroed metrics if no queue manager is provided.
 */
async function collectQueueMetrics(queueManager?: QueueManager): Promise<QueueMetrics> {
  if (!queueManager) {
    return { depth: 0, active_workers: 0, p95_wait_ms: 0 };
  }

  try {
    const stats = await queueManager.getStats();

    // Calculate p95 wait across all lanes
    let maxP95 = 0;
    for (const laneKey of Object.keys(stats.lanes)) {
      const lane = stats.lanes[laneKey];
      if (lane && lane.p95_wait_ms > maxP95) {
        maxP95 = lane.p95_wait_ms;
      }
    }

    return {
      depth: stats.depth,
      active_workers: stats.active_count,
      p95_wait_ms: maxP95,
    };
  } catch {
    return { depth: 0, active_workers: 0, p95_wait_ms: 0 };
  }
}

/**
 * Collect all system-wide metrics.
 *
 * @param pool - PostgreSQL connection pool (required)
 * @param queueManager - Optional queue manager for queue stats
 * @param costAggregator - Optional cost aggregator for cost data
 */
export async function getMetrics(
  pool: PgPool,
  queueManager?: QueueManager,
  costAggregator?: CostAggregator,
): Promise<MetricsResult> {
  const [runs, sessions, queue] = await Promise.all([
    collectRunMetrics(pool),
    collectSessionMetrics(pool),
    collectQueueMetrics(queueManager),
  ]);

  const breakdown: CostBreakdown = costAggregator
    ? costAggregator.getCostBreakdown()
    : {
        claude_tokens: { input_tokens: 0, output_tokens: 0, cost_usd: 0, calls: 0 },
        image_gen: { count: 0, cost_usd: 0 },
        sandbox_compute: { count: 0, cost_usd: 0 },
        connector_usage: { count: 0, cost_usd: 0 },
        total_usd: 0,
      };

  const totalUsd = costAggregator ? costAggregator.getTotalCost() : 0;

  return {
    runs,
    queue,
    cost: {
      total_usd: totalUsd,
      breakdown,
    },
    sessions,
    sandbox: getSandboxMetrics(),
    timestamp: new Date().toISOString(),
  };
}
