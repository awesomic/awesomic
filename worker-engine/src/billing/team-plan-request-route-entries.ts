// Not in the open-source edition. Private source: same path.
//
// Plans are not sold in this edition, so nobody asks the owner for one: no plan-request routes.
import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import type { RouteEntry } from "@/api/route-registry.ts";

export function createTeamPlanRequestRouteEntries(_deps: {
  withAuth: (handler: AuthHandler) => (req: Request) => Promise<Response>;
  [unused: string]: unknown;
}): RouteEntry<AuthContext>[] {
  return [];
}
