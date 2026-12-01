import type { AuthContext } from "./middleware/auth.ts";
import type { RouteEntry } from "./route-registry.ts";
import {
  USER_GITHUB_CONNECTION_PATH,
  USER_GITHUB_OAUTH_CALLBACK_PATH,
  USER_GITHUB_OAUTH_START_PATH,
} from "./routes/user-github-connection.ts";
import type { ServerRouteEntriesScope } from "./server-route-entries.ts";

/**
 * Accounts a user connects for themselves: personal Claude and Codex
 * subscriptions and their own GitHub connection. Each route reads and writes only
 * the signed-in user's rows.
 */
export function buildPersonalConnectionRouteEntries(
  scope: ServerRouteEntriesScope,
): Array<RouteEntry<AuthContext> | false | null | undefined> {
  const { providerSubscriptionRoutes, githubConnectionRoutes } = scope;

  return [
    providerSubscriptionRoutes && {
      id: "provider-subscriptions.accounts.list",
      method: "GET",
      path: "/provider-subscription-accounts",
      access: "auth",
      handler: providerSubscriptionRoutes.list,
    },
    providerSubscriptionRoutes && {
      id: "provider-subscriptions.accounts.create",
      method: "POST",
      path: "/provider-subscription-accounts",
      access: "auth",
      handler: providerSubscriptionRoutes.create,
    },
    providerSubscriptionRoutes && {
      id: "provider-subscriptions.accounts.usage",
      method: "GET",
      path: "/provider-subscription-accounts/usage",
      access: "auth",
      handler: providerSubscriptionRoutes.usage,
    },
    providerSubscriptionRoutes && {
      id: "provider-subscriptions.accounts.remaining-usage",
      method: "GET",
      path: "/provider-subscription-accounts/:accountId(uuid)/remaining-usage",
      access: "auth",
      handler: providerSubscriptionRoutes.remainingUsage,
    },
    providerSubscriptionRoutes && {
      id: "provider-subscriptions.accounts.patch",
      method: "PATCH",
      path: "/provider-subscription-accounts/:accountId(uuid)",
      access: "auth",
      handler: providerSubscriptionRoutes.patch,
    },
    providerSubscriptionRoutes && {
      id: "provider-subscriptions.accounts.disconnect",
      method: "DELETE",
      path: "/provider-subscription-accounts/:accountId(uuid)",
      access: "auth",
      handler: providerSubscriptionRoutes.disconnect,
    },
    providerSubscriptionRoutes && {
      id: "provider-subscriptions.accounts.move",
      method: "POST",
      path: "/provider-subscription-accounts/:accountId(uuid)/move",
      access: "auth",
      handler: providerSubscriptionRoutes.move,
    },
    providerSubscriptionRoutes && {
      id: "provider-subscriptions.accounts.reconnect",
      method: "POST",
      path: "/provider-subscription-accounts/:accountId(uuid)/reconnect",
      access: "auth",
      handler: providerSubscriptionRoutes.reconnect,
    },
    providerSubscriptionRoutes && {
      id: "provider-subscriptions.accounts.acknowledge-risk",
      method: "POST",
      path: "/provider-subscription-accounts/:accountId(uuid)/acknowledge-risk",
      access: "auth",
      handler: providerSubscriptionRoutes.acknowledgeRisk,
    },
    providerSubscriptionRoutes && {
      id: "provider-subscriptions.custom-proxies.create",
      method: "POST",
      path: "/provider-subscription-custom-proxies",
      access: "auth",
      handler: providerSubscriptionRoutes.createCustomProxy,
    },
    providerSubscriptionRoutes && {
      id: "provider-subscriptions.device-flows.start",
      method: "POST",
      path: "/provider-subscription-device-flows",
      access: "auth",
      handler: providerSubscriptionRoutes.startDeviceFlow,
    },
    providerSubscriptionRoutes && {
      id: "provider-subscriptions.device-flows.get",
      method: "GET",
      path: "/provider-subscription-device-flows/:flowId(uuid)",
      access: "auth",
      handler: providerSubscriptionRoutes.getDeviceFlow,
    },
    providerSubscriptionRoutes && {
      id: "provider-subscriptions.device-flows.cancel",
      method: "DELETE",
      path: "/provider-subscription-device-flows/:flowId(uuid)",
      access: "auth",
      handler: providerSubscriptionRoutes.cancelDeviceFlow,
    },
    providerSubscriptionRoutes && {
      id: "provider-subscriptions.eligibility",
      method: "GET",
      path: "/provider-subscription-eligibility",
      access: "auth",
      handler: providerSubscriptionRoutes.eligibility,
    },
    providerSubscriptionRoutes && {
      id: "provider-subscriptions.provenance",
      method: "GET",
      path: "/provider-subscription-provenance/:sessionId(uuid)/:messageId(uuid)",
      access: "auth",
      handler: providerSubscriptionRoutes.getProvenance,
    },
    githubConnectionRoutes && {
      id: "github-connection.get",
      method: "GET",
      path: USER_GITHUB_CONNECTION_PATH,
      access: "auth",
      handler: githubConnectionRoutes.get,
    },
    githubConnectionRoutes && {
      id: "github-connection.oauth.start",
      method: "GET",
      path: USER_GITHUB_OAUTH_START_PATH,
      access: "auth",
      handler: githubConnectionRoutes.oauthStart,
    },
    githubConnectionRoutes && {
      id: "github-connection.oauth.callback",
      method: "GET",
      path: USER_GITHUB_OAUTH_CALLBACK_PATH,
      access: "auth",
      handler: githubConnectionRoutes.oauthCallback,
    },
    githubConnectionRoutes && {
      id: "github-connection.delete",
      method: "DELETE",
      path: USER_GITHUB_CONNECTION_PATH,
      access: "auth",
      handler: githubConnectionRoutes.remove,
    },
  ];
}
