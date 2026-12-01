import type Redis from "ioredis";
import type { PgPool } from "@/db/pool.ts";
import type { WorkerConfig } from "@/shared/config.ts";
import type { AuthContext } from "./middleware/auth.ts";
import { type AuthHandler, createAuthMiddleware } from "./middleware/auth.ts";
import { withErrorHandler } from "./middleware/error-handler.ts";
import type { RouteEntry } from "./route-registry.ts";
import {
  AWESOMIC_CONNECT_CALLBACK_PATH,
  AWESOMIC_CONNECT_SKIP_PATH,
  AWESOMIC_CONNECT_START_PATH,
  AWESOMIC_CONNECTION_PATH,
  AWESOMIC_PREFLIGHT_PATH,
  createAwesomicConnectionHandlers,
} from "./routes/awesomic-connection.ts";
import type { ServerRouteEntriesScope } from "./server-route-entries.ts";

/**
 * This Studio's connection to Awesomic (open-source edition). With no Awesomic URL (Awesomic
 * itself) only the read route is mounted, and it answers `{enabled: false}`.
 */
export function createAwesomicRouteScope(
  deps: { pool: PgPool; redis: Redis },
  config: Partial<Pick<WorkerConfig, "awesomicUrl" | "publicAppUrl">>,
) {
  const handlers = createAwesomicConnectionHandlers({
    pool: deps.pool,
    stateStore: deps.redis,
    awesomicUrl: config.awesomicUrl ?? null,
    publicAppUrl: config.publicAppUrl ?? "http://localhost:5173",
  });
  const { withAuth } = createAuthMiddleware(deps.pool);
  const wrap = (handler: AuthHandler) => withErrorHandler(withAuth(handler));
  return {
    awesomicRoutes: {
      enabled: Boolean(config.awesomicUrl),
      get: wrap(handlers.get),
      preflight: wrap(handlers.preflight),
      start: wrap(handlers.start),
      callback: wrap(handlers.callback),
      skip: wrap(handlers.skip),
      disconnect: wrap(handlers.disconnect),
    },
  };
}

export function buildAwesomicRouteEntries(
  scope: ServerRouteEntriesScope,
): Array<RouteEntry<AuthContext> | false | null | undefined> {
  const routes = (scope as Partial<ReturnType<typeof createAwesomicRouteScope>>).awesomicRoutes;
  if (!routes) return [];
  const on = routes.enabled;
  return [
    {
      id: "awesomic.connection.get",
      method: "GET",
      path: AWESOMIC_CONNECTION_PATH,
      access: "auth",
      handler: routes.get,
    },
    on && {
      id: "awesomic.connection.delete",
      method: "DELETE",
      path: AWESOMIC_CONNECTION_PATH,
      access: "auth",
      handler: routes.disconnect,
    },
    on && {
      id: "awesomic.connect.preflight",
      method: "GET",
      path: AWESOMIC_PREFLIGHT_PATH,
      access: "auth",
      handler: routes.preflight,
    },
    on && {
      id: "awesomic.connect.start",
      method: "POST",
      path: AWESOMIC_CONNECT_START_PATH,
      access: "auth",
      handler: routes.start,
    },
    on && {
      id: "awesomic.connect.callback",
      method: "GET",
      path: AWESOMIC_CONNECT_CALLBACK_PATH,
      access: "auth",
      handler: routes.callback,
    },
    on && {
      id: "awesomic.connect.skip",
      method: "POST",
      path: AWESOMIC_CONNECT_SKIP_PATH,
      access: "auth",
      handler: routes.skip,
    },
  ];
}
