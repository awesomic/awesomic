import type { AuthContext } from "./middleware/auth.ts";
import type { RouteEntry } from "./route-registry.ts";
import type { ServerRouteEntriesScope } from "./server-route-entries.ts";

export function buildMcpRouteEntries(scope: ServerRouteEntriesScope): Array<RouteEntry<AuthContext>> {
  return [
    {
      id: "mcp.servers.list",
      method: "GET",
      path: "/mcp/servers",
      access: "auth",
      handler: scope.wrappedListMcpServers,
    },
    {
      id: "mcp.servers.create",
      method: "POST",
      path: "/mcp/servers",
      access: "auth",
      handler: scope.wrappedCreateMcpServer,
    },
    {
      id: "mcp.servers.install",
      method: "POST",
      path: "/mcp/servers/:serverId(segment)/installations",
      access: "auth",
      handler: scope.wrappedInstallMcpServer,
    },
    {
      id: "mcp.servers.get",
      method: "GET",
      path: "/mcp/servers/:serverId(segment)",
      access: "auth",
      handler: scope.wrappedGetMcpServer,
    },
    {
      id: "mcp.servers.update",
      method: "PATCH",
      path: "/mcp/servers/:serverId(segment)",
      access: "auth",
      handler: scope.wrappedUpdateMcpServer,
    },
    {
      id: "mcp.servers.delete",
      method: "DELETE",
      path: "/mcp/servers/:serverId(segment)",
      access: "auth",
      handler: scope.wrappedDeleteMcpServer,
    },
    {
      id: "mcp.installations.list",
      method: "GET",
      path: "/mcp/installations",
      access: "auth",
      handler: scope.wrappedListMcpInstallations,
    },
    {
      id: "mcp.installations.test",
      method: "POST",
      path: "/mcp/installations/:installationId(uuid)/test",
      access: "auth",
      handler: scope.wrappedTestMcpInstallation,
    },
    {
      id: "mcp.secrets.put",
      method: "PUT",
      path: "/mcp/installations/:installationId(uuid)/secrets/:secretName(segment)",
      access: "auth",
      handler: scope.wrappedPutMcpSecret,
    },
    {
      id: "mcp.secrets.delete",
      method: "DELETE",
      path: "/mcp/installations/:installationId(uuid)/secrets/:secretName(segment)",
      access: "auth",
      handler: scope.wrappedDeleteMcpSecret,
    },
    {
      id: "mcp.installations.bindings",
      method: "POST",
      path: "/mcp/installations/:installationId(uuid)/bindings",
      access: "auth",
      handler: scope.wrappedBindMcpInstallation,
    },
    {
      id: "mcp.installations.unbind",
      method: "DELETE",
      path: "/mcp/installations/:installationId(uuid)/bindings",
      access: "auth",
      handler: scope.wrappedUnbindMcpInstallation,
    },
    {
      id: "mcp.availability",
      method: "GET",
      path: "/mcp/availability",
      access: "auth",
      handler: scope.wrappedGetMcpAvailability,
    },
    {
      id: "mcp.oauth.start",
      method: "GET",
      path: "/mcp/installations/:installationId(segment)/oauth/start",
      access: "auth",
      handler: scope.wrappedMcpOAuthStart,
    },
    {
      id: "mcp.oauth.callback",
      method: "GET",
      when: ({ pathname }) => pathname === "/mcp/oauth/callback" || pathname === "/api/mcp/oauth/callback",
      access: "auth",
      handler: scope.wrappedMcpOAuthCallback,
    },
    {
      id: "mcp.custom-oauth.start",
      method: "POST",
      path: "/mcp/installations/:installationId(uuid)/oauth/start",
      access: "auth",
      handler: scope.wrappedCustomMcpOAuthStart,
    },
  ];
}
