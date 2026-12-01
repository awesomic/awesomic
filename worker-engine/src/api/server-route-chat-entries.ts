import { type ChatCoreDeps, createChatCoreRouteEntries } from "@/api/routes/chat-core-routes.ts";
import { createChatNotifyRouteEntries } from "@/api/routes/chat-notify-routes.ts";
import { createInboxRouteEntries } from "@/api/routes/inbox-routes.ts";

import type { AuthContext } from "./middleware/auth.ts";
import type { RouteEntry } from "./route-registry.ts";
import type { ServerRouteEntriesScope } from "./server-route-entries.ts";
export function buildChatRouteEntries(scope: ServerRouteEntriesScope): Array<RouteEntry<AuthContext>> {
  if (!scope.chatCoreDeps) return [];
  const deps = scope.chatCoreDeps as ChatCoreDeps;
  return [
    ...createChatCoreRouteEntries(deps),
    ...createChatNotifyRouteEntries(deps),
    ...createInboxRouteEntries(deps.pool),
  ];
}
