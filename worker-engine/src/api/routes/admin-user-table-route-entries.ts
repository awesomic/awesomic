// Not in the open-source edition. Private source: same path.
// The open-source edition has no admin area: no admin users-table route is registered.
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { RouteEntry } from "@/api/route-registry.ts";

export function createAdminUserTableRouteEntries(_deps: { [dep: string]: unknown }): RouteEntry<AuthContext>[] {
  return [];
}
