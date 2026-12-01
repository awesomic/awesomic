import type { AppsRoutes } from "./apps-composition.ts";
import type { AuthContext } from "./middleware/auth.ts";
import type { RouteEntry } from "./route-registry.ts";
import { APPS_CATALOG_NAMES_PATH, APPS_CATALOG_PATH } from "./routes/apps-catalog.ts";
import { APPS_CATALOG_DETAIL_PATH } from "./routes/apps-catalog-detail.ts";
import { APPS_COMPOSIO_WEBHOOK_PATH } from "./routes/apps-composio-webhook.ts";
import {
  APPS_CONNECT_CALLBACK_PATH,
  APPS_CONNECT_GO_PATH,
  APPS_CONNECT_START_PATH,
  APPS_CONNECTIONS_PATH,
} from "./routes/apps-connections.ts";
import { APPS_INTEREST_PATH } from "./routes/apps-interest.ts";
import { APPS_LOGOS_PATH } from "./routes/apps-logos.ts";
import { APPS_SCOPES_PATH } from "./routes/apps-scopes.ts";
import { CONNECTED_PATH } from "./routes/connected.ts";
import type { ServerRouteEntriesScope } from "./server-route-entries.ts";

/**
 * Personal apps a user connects through Composio (Gmail, Slack, …). The go and
 * callback steps run in a system browser without the app's session, so they are
 * public and authenticate by their one-time handoff/state, the chain cookie and,
 * for a chain handed to the system browser, its typed confirmation code (see
 * `routes/apps-connections.ts`); the webhook authenticates by its HMAC. The
 * catalog is public too: it carries the app catalog and config flags, never user data,
 * and the system-browser connected page needs app names without a session. App
 * logos are public as well: an `<img>` sends no session.
 */
export function buildAppsRouteEntries(
  scope: ServerRouteEntriesScope,
): Array<RouteEntry<AuthContext> | false | null | undefined> {
  const appsRoutes = scope.appsRoutes as AppsRoutes | undefined;
  if (!appsRoutes) return [];
  return [
    { id: "apps.catalog", method: "GET", path: APPS_CATALOG_PATH, access: "public", handler: appsRoutes.catalog },
    {
      id: "apps.catalog.detail",
      method: "GET",
      path: `${APPS_CATALOG_DETAIL_PATH}/:toolkit(segment)/detail`,
      access: "public",
      handler: appsRoutes.catalogDetail,
    },
    {
      id: "apps.catalog.names",
      method: "GET",
      path: APPS_CATALOG_NAMES_PATH,
      access: "public",
      handler: appsRoutes.catalogNames,
    },
    {
      id: "apps.logos",
      method: "GET",
      path: `${APPS_LOGOS_PATH}/:toolkit(segment)`,
      access: "public",
      handler: appsRoutes.logo,
    },
    {
      id: "apps.connections.list",
      method: "GET",
      path: APPS_CONNECTIONS_PATH,
      access: "auth",
      handler: appsRoutes.listConnections,
    },
    {
      id: "apps.connections.start",
      method: "POST",
      path: APPS_CONNECT_START_PATH,
      access: "auth",
      handler: appsRoutes.start,
    },
    { id: "apps.connections.go", method: "GET", path: APPS_CONNECT_GO_PATH, access: "public", handler: appsRoutes.go },
    {
      id: "apps.connections.confirm",
      method: "POST",
      path: APPS_CONNECT_GO_PATH,
      access: "public",
      handler: appsRoutes.confirm,
    },
    {
      id: "apps.connections.callback",
      method: "GET",
      path: APPS_CONNECT_CALLBACK_PATH,
      access: "public",
      handler: appsRoutes.callback,
    },
    {
      id: "apps.connections.patch",
      method: "PATCH",
      path: `${APPS_CONNECTIONS_PATH}/:connectionId(uuid)`,
      access: "auth",
      handler: appsRoutes.patchConnection,
    },
    {
      id: "apps.connections.delete",
      method: "DELETE",
      path: `${APPS_CONNECTIONS_PATH}/:connectionId(uuid)`,
      access: "auth",
      handler: appsRoutes.deleteConnection,
    },
    {
      id: "apps.connections.activity",
      method: "GET",
      path: `${APPS_CONNECTIONS_PATH}/:connectionId(uuid)/activity`,
      access: "auth",
      handler: appsRoutes.activity,
    },
    { id: "apps.scopes.put", method: "PUT", path: APPS_SCOPES_PATH, access: "auth", handler: appsRoutes.putScope },
    {
      id: "apps.scopes.delete",
      method: "DELETE",
      path: `${APPS_SCOPES_PATH}/:scopeId(uuid)`,
      access: "auth",
      handler: appsRoutes.deleteScope,
    },
    { id: "connected.list", method: "GET", path: CONNECTED_PATH, access: "auth", handler: appsRoutes.connected },
    {
      id: "apps.interest.record",
      method: "POST",
      path: APPS_INTEREST_PATH,
      access: "auth",
      handler: appsRoutes.recordInterest,
    },
    {
      id: "apps.interest.read",
      method: "GET",
      path: APPS_INTEREST_PATH,
      access: "auth",
      handler: appsRoutes.readInterest,
    },
    {
      id: "apps.composio.webhook",
      method: "POST",
      path: APPS_COMPOSIO_WEBHOOK_PATH,
      access: "public",
      handler: appsRoutes.composioWebhook,
    },
  ];
}
