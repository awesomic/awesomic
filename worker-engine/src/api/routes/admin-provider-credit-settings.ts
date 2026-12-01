// Not in the open-source edition. Private source: same path.
// The open-source edition has no admin area: no provider-credit settings route is registered.
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { RouteEntry } from "@/api/route-registry.ts";

export function buildAdminProviderCreditSettingsRouteEntries(_pool: unknown): RouteEntry<AuthContext>[] {
  return [];
}
