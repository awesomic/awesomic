/**
 * Push route wiring — the auth/error wrappers and route dependencies shared by
 * browser Web Push and native iOS token registration.
 *
 * Keeping this assembly out of `server.ts` lets both delivery channels evolve
 * without regrowing the server composition root.
 */

import type Redis from "ioredis";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createRateLimiter } from "@/api/middleware/rate-limit.ts";
import type { PgPool } from "@/db/pool.ts";
import type { WebPushConfig } from "@/push/web-push-config.ts";
import { createNativePushTokenRoutes } from "./native-push-tokens.ts";
import { createPushConfigRoutes } from "./push-config.ts";
import { createPushSubscriptionRoutes, PUSH_SUBSCRIPTION_USER_MAX_REQUESTS_PER_MINUTE } from "./push-subscriptions.ts";

type Wrapper = (handler: (req: Request) => Promise<Response> | Response) => (req: Request) => Promise<Response>;
type AuthWrapper = (
  handler: (req: Request, ctx: AuthContext) => Promise<Response>,
) => (req: Request) => Promise<Response>;

export interface PushRouteWiringDeps {
  pool: PgPool;
  redis: Redis;
  webPushConfig: WebPushConfig | undefined;
  withAuth: AuthWrapper;
  withErrorHandler: Wrapper;
}

export function createPushRouteHandlers(deps: PushRouteWiringDeps) {
  const { withAuth, withErrorHandler } = deps;
  const pushSubscriptionUserRateLimiter = createRateLimiter(deps.redis, {
    maxRequests: PUSH_SUBSCRIPTION_USER_MAX_REQUESTS_PER_MINUTE,
    windowSec: 60,
    prefix: "rl:push-subscription-user:",
  });
  const pushSubscriptionRoutes = createPushSubscriptionRoutes(deps.pool, pushSubscriptionUserRateLimiter);
  const nativePushTokenRoutes = createNativePushTokenRoutes(deps.pool);
  if (!deps.webPushConfig) throw new Error("Web Push configuration was not admitted at startup");
  const pushConfigRoutes = createPushConfigRoutes(deps.webPushConfig);

  return {
    wrappedGetPushConfig: withErrorHandler(withAuth(() => pushConfigRoutes.get())),
    wrappedCreatePushSubscription: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => pushSubscriptionRoutes.create(req, ctx)),
    ),
    wrappedDeletePushSubscription: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => pushSubscriptionRoutes.remove(req, ctx)),
    ),
    wrappedCreateNativePushToken: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => nativePushTokenRoutes.create(req, ctx)),
    ),
    wrappedDeleteNativePushToken: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => nativePushTokenRoutes.remove(req, ctx)),
    ),
  };
}
