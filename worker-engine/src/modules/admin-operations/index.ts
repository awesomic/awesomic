// Not in the open-source edition. Private source: same path.
// The open-source edition has no admin area: no Operations route is registered.
import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import type { RouteEntry } from "@/api/route-registry.ts";

export function createAdminOperationsRouteEntries(_deps: {
  marketplace: ((marketplaceUserId: string) => unknown) | null;
  protect: (handler: AuthHandler) => (req: Request) => Promise<Response>;
  [dep: string]: unknown;
}): RouteEntry<AuthContext>[] {
  return [];
}
