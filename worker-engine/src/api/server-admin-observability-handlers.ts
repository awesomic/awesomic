import type Redis from "ioredis";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import type { PgPool } from "@/db/pool.ts";
import type { createAuthMiddleware } from "./middleware/auth.ts";
import { withErrorHandler } from "./middleware/error-handler.ts";
import { createAdminChatHealthHandlers } from "./routes/admin-chat-health.ts";
import { createAdminErrorHandlers } from "./routes/admin-errors.ts";
import { createAdminFactoryHandlers } from "./routes/admin-factory.ts";

interface AdminObservabilityServerHandlerDeps {
  pool: PgPool;
  redis: Redis;
  chatEventBus?: ChatEventBus;
  withAuth: ReturnType<typeof createAuthMiddleware>["withAuth"];
}

/** Compose the authenticated admin observability routes outside the server root. */
export function createServerAdminObservabilityHandlers(deps: AdminObservabilityServerHandlerDeps) {
  const adminErrors = createAdminErrorHandlers(deps.pool);
  const adminChatHealth = createAdminChatHealthHandlers(deps.pool, deps.chatEventBus);
  const adminFactory = createAdminFactoryHandlers(deps.pool, deps.redis);

  return {
    wrappedAdminErrorSummary: withErrorHandler(deps.withAuth((req, ctx) => adminErrors.handleGetSummary(req, ctx))),
    wrappedAdminErrorRuns: withErrorHandler(deps.withAuth((req, ctx) => adminErrors.handleGetRuns(req, ctx))),
    wrappedAdminErrorDaily: withErrorHandler(deps.withAuth((req, ctx) => adminErrors.handleGetDaily(req, ctx))),
    wrappedAdminChatHealth: withErrorHandler(deps.withAuth((req, ctx) => adminChatHealth.handleRequest(req, ctx))),
    wrappedAdminFactorySnapshot: withErrorHandler(deps.withAuth((req, ctx) => adminFactory.handleSnapshot(req, ctx))),
  };
}
