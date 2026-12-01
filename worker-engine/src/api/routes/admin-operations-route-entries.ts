// Not in the open-source edition. Private source: same path.
//
// Not in this edition: the route table carries none of its paths.
import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import type { RouteEntry } from "@/api/route-registry.ts";

export function createServerAdminOperationsRouteEntries(_deps: {
  protect: (handler: AuthHandler) => (req: Request) => Promise<Response>;
  [dep: string]: unknown;
}): RouteEntry<AuthContext>[] {
  return [];
}
