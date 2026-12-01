// Not in the open-source edition. Private source: same path.
import { type AuthContext, createAuthMiddleware } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import type { PgPool } from "@/db/pool.ts";
import { notInstalledAsyncHandler } from "@/ee/not-installed.ts";

export const ADMIN_CAPACITY_PATH = "/admin/capacity";

/** Same route id, path and auth wrapping as the private module; a signed-in caller gets the not-installed 404. */
export function buildAdminCapacityRouteEntries(pool: PgPool): RouteEntry<AuthContext>[] {
  const { withAuth } = createAuthMiddleware(pool);
  const handler = withErrorHandler(withAuth(notInstalledAsyncHandler));
  return [{ id: "admin.capacity", method: "GET", path: ADMIN_CAPACITY_PATH, access: "auth", handler }];
}
