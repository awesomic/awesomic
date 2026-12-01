import type { PgPool } from "@/db/pool.ts";
import { loadConfigSafe } from "@/shared/config.ts";
import { createFallbackTrendsLoader } from "./lib/explore-fallback-trends.ts";
import type { AuthContext, createAuthMiddleware } from "./middleware/auth.ts";
import { withErrorHandler } from "./middleware/error-handler.ts";
import { createRateLimiter } from "./middleware/rate-limit.ts";
import type { RouteEntry } from "./route-registry.ts";
import { createExploreAdminFeaturedHandlers } from "./routes/explore-admin-featured.ts";
import { createExploreFeaturedHandlers } from "./routes/explore-featured.ts";
import type { ServerRouteEntriesScope } from "./server-route-entries.ts";

type AuthMiddleware = ReturnType<typeof createAuthMiddleware>;

/** Wraps the Explore handlers once, so each route carries the auth its `access` field declares. */
export function createExploreServerScope(
  deps: { pool: PgPool; redis?: Parameters<typeof createRateLimiter>[0] | null },
  { withAuth, withOptionalAuth }: Pick<AuthMiddleware, "withAuth" | "withOptionalAuth">,
) {
  const anonymousLimiter = deps.redis
    ? createRateLimiter(deps.redis, { maxRequests: 60, windowSec: 60, prefix: "rl:explore-featured-anonymous:" })
    : undefined;
  const fallbackTrends = createFallbackTrendsLoader({
    pool: deps.pool,
    // Production reads its own trends; every other deployment borrows production's public cover cards.
    publicAppUrl: loadConfigSafe().publicAppUrl ?? "",
  });
  const featured = createExploreFeaturedHandlers(deps.pool, anonymousLimiter, fallbackTrends);
  const admin = createExploreAdminFeaturedHandlers(deps.pool);
  return {
    exploreFeaturedList: withErrorHandler(withOptionalAuth(featured.list)),
    exploreAdminFeaturedList: withErrorHandler(withAuth(admin.list)),
    exploreAdminFeaturedReplace: withErrorHandler(withAuth(admin.replace)),
  };
}

export function buildExploreRouteEntries(
  scope: ServerRouteEntriesScope,
): Array<RouteEntry<AuthContext> | false | null | undefined> {
  const { exploreFeaturedList, exploreAdminFeaturedList, exploreAdminFeaturedReplace } = scope;
  return [
    {
      id: "explore.featured",
      method: "GET",
      path: "/explore/featured",
      access: "optional-auth",
      handler: exploreFeaturedList,
    },
  ];
}
