import type { AuthContext } from "./middleware/auth.ts";
import type { RouteEntry } from "./route-registry.ts";
import { createWorkItemRouteEntries } from "./routes/work-item-routes.ts";
import type { ServerRouteEntriesScope } from "./server-route-entries.ts";

/** Slice-owned routes wrap authenticated handlers with withChatV1Flag before mounting. */
export function buildWorkItemRouteEntries(scope: ServerRouteEntriesScope): Array<RouteEntry<AuthContext>> {
  return scope.workItemDeps ? createWorkItemRouteEntries(scope.workItemDeps) : [];
}
