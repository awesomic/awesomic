// Not in the open-source edition. Private source: same path.
//
// No team plans in this edition: no team-plans routes.
import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import type { RouteEntry } from "@/api/route-registry.ts";

export function createTeamPlansRouteEntries(_deps: {
  withAuth: (handler: AuthHandler) => (req: Request) => Promise<Response>;
  [unused: string]: unknown;
}): RouteEntry<AuthContext>[] {
  return [];
}
