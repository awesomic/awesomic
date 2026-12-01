import type { AuthContext } from "./middleware/auth.ts";
import type { RouteEntry } from "./route-registry.ts";
import { type ChatAgentDeps, createChatAgentRouteEntries } from "./routes/chat-agent-routes.ts";
import type { ServerRouteEntriesScope } from "./server-route-entries.ts";
export function buildChatAgentRouteEntries(scope: ServerRouteEntriesScope): Array<RouteEntry<AuthContext>> {
  return scope.chatAgentDeps ? createChatAgentRouteEntries(scope.chatAgentDeps as ChatAgentDeps) : [];
}
