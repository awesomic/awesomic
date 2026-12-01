import type Redis from "ioredis";
import { requireRealAdmin } from "@/auth/require-real-admin.ts";
import type { PgPool } from "@/db/pool.ts";
import type { CostAggregator } from "@/monitoring/cost-aggregator.ts";
import type { QueueManager } from "@/queue/queue-manager.ts";
import type { createAuthMiddleware } from "./middleware/auth.ts";
import { withErrorHandler } from "./middleware/error-handler.ts";
import { createHealthHandler, createReadyHandler } from "./routes/health.ts";
import { createMetricsHandler } from "./routes/metrics.ts";
import { createQueueStatsHandler } from "./routes/queue-stats.ts";

interface OperationalHandlerDeps {
  pool: PgPool;
  redis: Redis;
  queueManager?: QueueManager;
  costAggregator?: CostAggregator;
  runtimeAdmissionReady?: () => boolean;
  isShuttingDown?: () => boolean;
  withAuth: ReturnType<typeof createAuthMiddleware>["withAuth"];
}

/**
 * Metrics and queue counts cover every customer at once, so only a real platform admin reads them
 * (`requireRealAdmin` below); this is what an impersonated session is told.
 */
const IMPERSONATION_REFUSAL = "An impersonated session cannot read platform metrics";

/** Compose the health, readiness, metrics, and queue endpoints in one operational boundary. */
export function createServerOperationalHandlers(deps: OperationalHandlerDeps) {
  const metrics = createMetricsHandler(deps.pool, deps.redis, deps.costAggregator);
  const queueStats = deps.queueManager ? createQueueStatsHandler(deps.queueManager) : null;

  return {
    healthHandler: withErrorHandler(createHealthHandler(deps.redis, deps.isShuttingDown)),
    readyHandler: withErrorHandler(
      createReadyHandler(deps.pool, deps.redis, deps.queueManager, deps.runtimeAdmissionReady),
    ),
    metricsHandler: withErrorHandler(
      deps.withAuth(async (_req, ctx) => {
        requireRealAdmin(ctx, IMPERSONATION_REFUSAL);
        return metrics();
      }),
    ),
    queueStatsHandler: queueStats
      ? withErrorHandler(
          deps.withAuth(async (_req, ctx) => {
            requireRealAdmin(ctx, IMPERSONATION_REFUSAL);
            return queueStats();
          }),
        )
      : null,
  };
}
