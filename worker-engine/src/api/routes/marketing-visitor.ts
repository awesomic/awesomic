// Not in the open-source edition. Private source: same path.
// The open-source edition registers no marketing visitor routes. The paths stay, so the
// cross-site and rate-limit lists that name them keep compiling; nothing answers them.
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { RouteEntry } from "@/api/route-registry.ts";

export const MARKETING_VISITOR_PATH = "/marketing/visitor";
export const AD_CLICK_PATH = "/marketing/ad-click";

export function createMarketingVisitorRouteEntries(_deps: { [dep: string]: unknown }): RouteEntry<AuthContext>[] {
  return [];
}
