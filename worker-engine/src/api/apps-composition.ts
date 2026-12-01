import type Redis from "ioredis";
import { createAppCatalogStore } from "@/apps/app-catalog-store.ts";
import { createConnectStateStore } from "@/apps/app-connect-state.ts";
import { createConfiguredComposioClient } from "@/apps/app-connection-revoke.ts";
import { createAppConnectionsStore } from "@/apps/app-connections-store.ts";
import { createAppInterestStore } from "@/apps/app-interest-store.ts";
import { createConfiguredAppsRuntime } from "@/apps/apps-runtime.ts";
import type { AppsRuntime } from "@/apps/apps-service.ts";
import { createComposioDetailCache } from "@/apps/composio-detail-cache.ts";
import type { BillingService } from "@/billing/billing-service.ts";
import type { PgPool } from "@/db/pool.ts";
import { createBrokeredMediaLedger } from "@/monitoring/brokered-media-ledger.ts";
import { DEFAULT_COMPOSIO_BASE_URL, type WorkerConfig } from "@/shared/config.ts";
import { type AuthContext, createAuthMiddleware } from "./middleware/auth.ts";
import { withErrorHandler } from "./middleware/error-handler.ts";
import { createRateLimiter } from "./middleware/rate-limit.ts";
import { createAdminAppsHealthHandler } from "./routes/admin-apps-health.ts";
import { createAppsActivityHandler } from "./routes/apps-activity.ts";
import {
  type AppsCatalogDeps,
  createAppsCatalogHandler,
  createAppsCatalogNamesHandler,
} from "./routes/apps-catalog.ts";
import { createAppsCatalogDetailHandler } from "./routes/apps-catalog-detail.ts";
import { createAppsComposioWebhookHandler } from "./routes/apps-composio-webhook.ts";
import { type AppsConnectionsHandlers, createAppsConnectionsHandlers } from "./routes/apps-connections.ts";
import { type AppsInterestHandlers, createAppsInterestHandlers } from "./routes/apps-interest.ts";
import { createAppsLogoHandler } from "./routes/apps-logos.ts";
import { createAppsScopesHandlers } from "./routes/apps-scopes.ts";
import { createConnectedHandler } from "./routes/connected.ts";

type AppsConfig = Pick<
  WorkerConfig,
  | "composioApiKey"
  | "composioWebhookSecret"
  | "composioBaseUrl"
  | "appsConnectOrigin"
  | "publicAppUrl"
  | "composioCallSurchargeUsd"
  | "billingMarginPercent"
>;

/**
 * The connected-apps runtime the sandbox tool broker serves `apps` from: app
 * charges go into the same Redis ledger the turn settles media from, the
 * balance check is billing's lock-free verdict. Null without a Composio key.
 */
export function createHostAppsRuntime(
  deps: {
    pool: PgPool;
    redis: Redis;
    billingService?: Pick<BillingService, "readQuotaVerdict">;
  },
  config: Partial<AppsConfig>,
): AppsRuntime | null {
  return createConfiguredAppsRuntime({
    pool: deps.pool,
    redis: deps.redis,
    ledger: createBrokeredMediaLedger(deps.redis),
    config,
    readQuotaVerdict: deps.billingService?.readQuotaVerdict,
  });
}

/** The connection or chat id is the last path segment; the route entry already constrained it to a UUID. */
function connectionIdOf(req: Request): string {
  return new URL(req.url).pathname.split("/").pop() ?? "";
}

/**
 * Personal apps through Composio, built in one place beside the route family
 * `server-route-apps-entries.ts` mounts. Config presence is the only switch:
 * without COMPOSIO_API_KEY the catalog says `enabled: false` and every other
 * route answers 404.
 */
export function createAppsComposition(deps: { pool: PgPool; redis: Redis; config: Partial<AppsConfig> }) {
  const { pool, redis, config } = deps;
  const client = createConfiguredComposioClient({
    composioApiKey: config.composioApiKey,
    composioBaseUrl: config.composioBaseUrl ?? DEFAULT_COMPOSIO_BASE_URL,
  });
  const store = createAppConnectionsStore(pool);
  const catalog = createAppCatalogStore(pool);
  const connectOrigin = config.appsConnectOrigin ?? null;
  const publicAppUrl = config.publicAppUrl ?? "http://localhost:5173";
  const scopes = createAppsScopesHandlers({ pool });
  const handlers = createAppsConnectionsHandlers({
    pool,
    redis,
    client,
    store,
    state: createConnectStateStore(redis),
    findApp: catalog.findForConnect,
    connectOrigin,
    publicAppUrl,
  });
  return {
    routeScope: {
      appsRoutes: wrapAppsRoutes(pool, {
        handlers,
        interest: createAppsInterestHandlers({
          enabled: client !== null,
          redis,
          interest: createAppInterestStore(pool),
        }),
        catalog: { enabled: client !== null, connectOrigin, publicAppUrl, catalog },
        catalogDetail: createAppsCatalogDetailHandler({
          pool,
          client,
          cache: createComposioDetailCache(),
          anonymousRateLimiter: createRateLimiter(redis, {
            maxRequests: 60,
            windowSec: 60,
            prefix: "rl:apps-catalog-detail:",
          }),
        }),
        scopes,
        activity: createAppsActivityHandler(pool),
        connected: createConnectedHandler(pool),
        composioWebhook: createAppsComposioWebhookHandler({
          redis,
          store,
          secret: client ? (config.composioWebhookSecret ?? null) : null,
        }),
        adminHealth: createAdminAppsHealthHandler({
          redis,
          configured: client !== null,
          marginPercent: config.billingMarginPercent ?? null,
        }),
      }),
    },
  };
}

/**
 * Session and error wrapping for the apps routes: signed-in routes use the
 * session; go and callback read a session only when one is present (it may
 * belong to someone else and is then refused); the catalog (the app catalog and
 * config flags, never user data) and the webhook have none. Notify me is signed in.
 */
export function wrapAppsRoutes(
  pool: PgPool,
  parts: {
    handlers: AppsConnectionsHandlers;
    interest: AppsInterestHandlers;
    catalog: AppsCatalogDeps;
    catalogDetail: (req: Request, ctx: AuthContext) => Promise<Response>;
    scopes: ReturnType<typeof createAppsScopesHandlers>;
    activity: (req: Request, ctx: AuthContext, connectionId: string) => Promise<Response>;
    connected: (req: Request, ctx: AuthContext) => Promise<Response>;
    composioWebhook: (req: Request) => Promise<Response>;
    adminHealth: (req: Request, ctx: AuthContext) => Promise<Response>;
  },
) {
  const { handlers } = parts;
  const { withAuth, withOptionalAuth } = createAuthMiddleware(pool);
  const withConnectionId =
    (handler: (req: Request, ctx: AuthContext, id: string) => Promise<Response>) => (req: Request, ctx: AuthContext) =>
      handler(req, ctx, connectionIdOf(req));
  const withActivityConnectionId =
    (handler: (req: Request, ctx: AuthContext, id: string) => Promise<Response>) =>
    (req: Request, ctx: AuthContext) => {
      const parts = new URL(req.url).pathname.split("/").filter(Boolean);
      return handler(req, ctx, parts.at(-2) ?? "");
    };
  return {
    catalog: withErrorHandler(createAppsCatalogHandler(parts.catalog)),
    catalogNames: withErrorHandler(createAppsCatalogNamesHandler(parts.catalog)),
    catalogDetail: withErrorHandler(withOptionalAuth(parts.catalogDetail)),
    logo: withErrorHandler(createAppsLogoHandler({ pool })),
    listConnections: withErrorHandler(withAuth(handlers.listConnections)),
    start: withErrorHandler(withAuth(handlers.start)),
    go: withErrorHandler(withOptionalAuth(handlers.go)),
    confirm: withErrorHandler(withOptionalAuth(handlers.confirm)),
    callback: withErrorHandler(withOptionalAuth(handlers.callback)),
    patchConnection: withErrorHandler(withAuth(withConnectionId(handlers.patch))),
    deleteConnection: withErrorHandler(withAuth(withConnectionId(handlers.remove))),
    putScope: withErrorHandler(withAuth(parts.scopes.put)),
    deleteScope: withErrorHandler(withAuth(withConnectionId(parts.scopes.remove))),
    activity: withErrorHandler(withAuth(withActivityConnectionId(parts.activity))),
    connected: withErrorHandler(withAuth(parts.connected)),
    recordInterest: withErrorHandler(withAuth(parts.interest.record)),
    readInterest: withErrorHandler(withAuth(parts.interest.read)),
    composioWebhook: withErrorHandler(parts.composioWebhook),
    adminHealth: withErrorHandler(withAuth(parts.adminHealth)),
  };
}

export type AppsRoutes = ReturnType<typeof wrapAppsRoutes>;
