// Not in the open-source edition. Private source: same path.
//
// No billing routes in this edition: the UI never asks (billing is not visible) and every turn takes
// the free branch without them, so the route table carries no `/billing/*` path at all.
import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import type { RouteEntry } from "@/api/route-registry.ts";

export interface BillingRouteDeps {
  withAuth: (handler: AuthHandler) => (req: Request) => Promise<Response>;
  talentTrialRateLimiter?: unknown;
}

export function createBillingRouteEntries(_deps: BillingRouteDeps): RouteEntry<AuthContext>[] {
  return [];
}
