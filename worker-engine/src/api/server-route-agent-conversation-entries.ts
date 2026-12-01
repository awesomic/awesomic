import type { PgPool } from "@/db/pool.ts";
import type { AuthContext, createAuthMiddleware } from "./middleware/auth.ts";
import { withErrorHandler } from "./middleware/error-handler.ts";
import type { RouteEntry } from "./route-registry.ts";
import {
  AGENT_SESSION_MESSAGES_ROUTE_PATH,
  createAgentSessionMessagesHandler,
} from "./routes/agent-session-messages.ts";
import {
  AGENT_TASK_CONVERSATION_ROUTE_PATH,
  createAgentTaskConversationHandler,
} from "./routes/agent-task-conversation.ts";
import type { ServerRouteEntriesScope } from "./server-route-entries.ts";

type AuthMiddleware = ReturnType<typeof createAuthMiddleware>;

export function createAgentConversationServerScope(
  deps: { pool: PgPool },
  { withAuth }: Pick<AuthMiddleware, "withAuth">,
) {
  const taskConversation = createAgentTaskConversationHandler(deps.pool);
  const sessionMessages = createAgentSessionMessagesHandler(deps.pool);
  return {
    v2AgentTaskConversationHandler: withErrorHandler(withAuth(taskConversation)),
    v2AgentSessionMessagesHandler: withErrorHandler(withAuth(sessionMessages)),
  };
}

export function buildAgentConversationRouteEntries(
  scope: ServerRouteEntriesScope,
): Array<RouteEntry<AuthContext> | false | null | undefined> {
  const { v2AgentTaskConversationHandler, v2AgentSessionMessagesHandler } = scope;
  return [
    v2AgentTaskConversationHandler && {
      id: "agent.task-conversation",
      method: "GET",
      path: AGENT_TASK_CONVERSATION_ROUTE_PATH,
      access: "auth",
      handler: v2AgentTaskConversationHandler,
    },
    v2AgentSessionMessagesHandler && {
      id: "agent.session-messages",
      method: "GET",
      path: AGENT_SESSION_MESSAGES_ROUTE_PATH,
      access: "auth",
      handler: v2AgentSessionMessagesHandler,
    },
  ];
}
