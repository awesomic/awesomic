/**
 * GET /queue/stats — Queue statistics endpoint.
 * Returns active jobs, pending jobs, and per-lane stats from the queue manager.
 */

import type { QueueManager } from "@/queue/queue-manager.ts";

export function createQueueStatsHandler(queueManager: QueueManager) {
  return async function handleQueueStats(): Promise<Response> {
    const stats = await queueManager.getStats();

    return new Response(
      JSON.stringify({
        active_jobs: stats.active_count,
        pending_jobs: stats.depth,
        p95_latency_ms: stats.p95_latency_ms,
        lanes: stats.lanes,
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  };
}
