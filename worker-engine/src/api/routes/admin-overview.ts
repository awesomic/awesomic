// Not in the open-source edition. Private source: same path.
import { type AuthContext, createAuthMiddleware } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import type { PgPool } from "@/db/pool.ts";
import { notInstalledAsyncHandler } from "@/ee/not-installed.ts";

export const ADMIN_OVERVIEW_PATH = "/admin/overview";

/** Same route ids, paths and auth wrapping as the private module; a signed-in caller gets the not-installed 404. */
export function buildAdminOverviewRouteEntries(pool: PgPool, ..._rest: unknown[]): RouteEntry<AuthContext>[] {
  const { withAuth } = createAuthMiddleware(pool);
  const handler = withErrorHandler(withAuth(notInstalledAsyncHandler));
  return [
    { id: "admin.overview", method: "GET", path: ADMIN_OVERVIEW_PATH, access: "auth", handler },
    { id: "admin.overview.live", method: "GET", path: `${ADMIN_OVERVIEW_PATH}/live`, access: "auth", handler },
    {
      id: "admin.overview.active-users",
      method: "GET",
      path: `${ADMIN_OVERVIEW_PATH}/active-users`,
      access: "auth",
      handler,
    },
    { id: "admin.overview.people", method: "GET", path: `${ADMIN_OVERVIEW_PATH}/people`, access: "auth", handler },
  ];
}
