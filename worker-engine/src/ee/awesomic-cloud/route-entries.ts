// Not in the open-source edition. Private source: same path.
//
// Awesomic Production's instance registry, content API and Self-hosted admin view: a self-hosted
// Studio serves none of them, so `/api/instances/*`, `/api/content/*` and the admin list answer 404.
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { RouteEntry } from "@/api/route-registry.ts";

export function buildAwesomicCloudRouteEntries(_scope: unknown): Array<RouteEntry<AuthContext>> {
  return [];
}
