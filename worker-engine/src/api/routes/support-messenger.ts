// Not in the open-source edition. Private source: same path.
//
// The support messenger is not in this edition: it mounts no route.
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { RouteEntry } from "@/api/route-registry.ts";

export function createSupportMessengerRouteEntries(_deps: unknown): RouteEntry<AuthContext>[] {
  return [];
}
