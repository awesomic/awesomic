import { createHostedMcpHandler } from "@/connect/hosted/route.ts";
import { canonicalResource, createOAuthRoutes } from "@/connect/oauth/routes.ts";
import type { PgPool } from "@/db/pool.ts";
import type { SubmitAgentTurnDeps } from "./lib/agent-turn-submit.ts";
import type { AuthContext, createAuthMiddleware } from "./middleware/auth.ts";
import { withErrorHandler } from "./middleware/error-handler.ts";
import type { RouteEntry } from "./route-registry.ts";
import { createConnectGrantRoutes } from "./routes/connect-grants.ts";
import { createConnectKeyRoutes } from "./routes/connect-keys.ts";
import type { ServerRouteEntriesScope } from "./server-route-entries.ts";

type ConnectRunServerDeps = {
  agentSessionStore?: SubmitAgentTurnDeps["store"];
  agentMessageQueue?: SubmitAgentTurnDeps["queue"];
  chatEventBus?: SubmitAgentTurnDeps["bus"];
  billingService?: SubmitAgentTurnDeps["billingService"];
  agentMessageTitleHook?: SubmitAgentTurnDeps["onUserMessage"];
};

export function createConnectRunDeps(deps: ConnectRunServerDeps): Omit<SubmitAgentTurnDeps, "pool"> | undefined {
  if (!deps.agentSessionStore || !deps.agentMessageQueue || !deps.chatEventBus) return undefined;
  return {
    store: deps.agentSessionStore,
    queue: deps.agentMessageQueue,
    bus: deps.chatEventBus,
    billingService: deps.billingService,
    onUserMessage: deps.agentMessageTitleHook,
  };
}

/**
 * Everything createServer needs for Connect, in one place: the pool, the run deps for
 * create_chat/send_chat_message, and the OAuth routes with consent wrapped in session auth.
 */
export function createConnectServerScope(
  deps: ConnectRunServerDeps & { pool: PgPool; redis: Parameters<typeof createOAuthRoutes>[0]["redis"] },
  withAuth: ReturnType<typeof createAuthMiddleware>["withAuth"],
) {
  const oauthRoutes = createOAuthRoutes({ pool: deps.pool, redis: deps.redis });
  return {
    connectPool: deps.pool,
    connectRunDeps: createConnectRunDeps(deps),
    connectOAuthRoutes: {
      ...oauthRoutes,
      authorizeContext: withErrorHandler(withAuth(oauthRoutes.authorizeContext)),
      consent: withErrorHandler(withAuth(oauthRoutes.consent)),
    },
  };
}

/** Signed-in connection-management routes. Public OAuth and /mcp routes arrive in later layers. */
export function buildConnectRouteEntries(
  scope: ServerRouteEntriesScope,
): Array<RouteEntry<AuthContext> | false | null | undefined> {
  const connectRoutes = scope.connectPool
    ? {
        keys: createConnectKeyRoutes(scope.connectPool, canonicalResource),
        grants: createConnectGrantRoutes(scope.connectPool),
      }
    : null;
  const oauthRoutes = scope.connectOAuthRoutes;
  const hostedMcp = scope.connectPool
    ? createHostedMcpHandler(scope.connectPool, {
        runDeps: scope.connectRunDeps,
      })
    : null;
  return [
    hostedMcp && {
      id: "connect.mcp",
      method: ["GET", "POST", "DELETE"],
      path: "/mcp",
      access: "raw",
      handler: hostedMcp,
    },
    oauthRoutes?.prm && {
      id: "connect.oauth.prm",
      method: "GET",
      path: "/.well-known/oauth-protected-resource",
      access: "public",
      handler: oauthRoutes.prm,
    },
    oauthRoutes?.options && {
      id: "connect.oauth.options.prm",
      method: "OPTIONS",
      path: "/.well-known/oauth-protected-resource",
      access: "public",
      handler: oauthRoutes.options,
    },
    oauthRoutes?.options && {
      id: "connect.oauth.options.prm.mcp",
      method: "OPTIONS",
      path: "/.well-known/oauth-protected-resource/mcp",
      access: "public",
      handler: oauthRoutes.options,
    },
    oauthRoutes?.options && {
      id: "connect.oauth.options.as-metadata",
      method: "OPTIONS",
      path: "/.well-known/oauth-authorization-server",
      access: "public",
      handler: oauthRoutes.options,
    },
    oauthRoutes?.options && {
      id: "connect.oauth.options.mcp",
      method: "OPTIONS",
      path: "/mcp",
      access: "public",
      handler: oauthRoutes.options,
    },
    oauthRoutes?.prmMcp && {
      id: "connect.oauth.prm.mcp",
      method: "GET",
      path: "/.well-known/oauth-protected-resource/mcp",
      access: "public",
      handler: oauthRoutes.prmMcp,
    },
    oauthRoutes?.asMetadata && {
      id: "connect.oauth.as-metadata",
      method: "GET",
      path: "/.well-known/oauth-authorization-server",
      access: "public",
      handler: oauthRoutes.asMetadata,
    },
    oauthRoutes?.options && {
      id: "connect.oauth.options.register",
      method: "OPTIONS",
      path: "/connect/oauth/register",
      access: "public",
      handler: oauthRoutes.options,
    },
    oauthRoutes?.options && {
      id: "connect.oauth.options.token",
      method: "OPTIONS",
      path: "/connect/oauth/token",
      access: "public",
      handler: oauthRoutes.options,
    },
    oauthRoutes?.options && {
      id: "connect.oauth.options.revoke",
      method: "OPTIONS",
      path: "/connect/oauth/revoke",
      access: "public",
      handler: oauthRoutes.options,
    },
    oauthRoutes?.register && {
      id: "connect.oauth.register",
      method: "POST",
      path: "/connect/oauth/register",
      access: "public",
      handler: oauthRoutes.register,
    },
    oauthRoutes?.token && {
      id: "connect.oauth.token",
      method: "POST",
      path: "/connect/oauth/token",
      access: "public",
      handler: oauthRoutes.token,
    },
    oauthRoutes?.revoke && {
      id: "connect.oauth.revoke",
      method: "POST",
      path: "/connect/oauth/revoke",
      access: "public",
      handler: oauthRoutes.revoke,
    },
    oauthRoutes?.authorizeContext && {
      id: "connect.oauth.authorize-context",
      method: "GET",
      path: "/connect/oauth/authorize-context",
      access: "auth",
      handler: oauthRoutes.authorizeContext,
    },
    oauthRoutes?.consent && {
      id: "connect.oauth.consent",
      method: "POST",
      path: "/connect/oauth/consent",
      access: "auth",
      handler: oauthRoutes.consent,
    },
    connectRoutes && {
      id: "connect.keys.list",
      method: "GET",
      path: "/connect/keys",
      access: "auth",
      handler: connectRoutes.keys.list,
    },
    connectRoutes && {
      id: "connect.keys.create",
      method: "POST",
      path: "/connect/keys",
      access: "auth",
      handler: connectRoutes.keys.create,
    },
    connectRoutes && {
      id: "connect.keys.revoke",
      method: "DELETE",
      path: "/connect/keys/:id(uuid)",
      access: "auth",
      handler: connectRoutes.keys.revoke,
    },
    connectRoutes && {
      id: "connect.grants.list",
      method: "GET",
      path: "/connect/grants",
      access: "auth",
      handler: connectRoutes.grants.list,
    },
    connectRoutes && {
      id: "connect.grants.revoke",
      method: "DELETE",
      path: "/connect/grants/:id(uuid)",
      access: "auth",
      handler: connectRoutes.grants.revoke,
    },
  ];
}
