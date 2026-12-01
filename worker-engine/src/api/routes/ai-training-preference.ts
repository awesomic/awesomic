// Not in the open-source edition. Private source: same path.
//
// Not in this edition: the route table carries none of its paths.
import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import type { PgPool } from "@/db/pool.ts";

export function createAiTrainingPreferenceRouteEntries(_deps: {
  pool: PgPool;
  withAuth: (handler: AuthHandler) => (req: Request) => Promise<Response>;
}): RouteEntry<AuthContext>[] {
  return [];
}
