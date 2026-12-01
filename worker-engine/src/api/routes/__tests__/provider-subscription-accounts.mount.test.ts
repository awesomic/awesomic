import { describe, expect, test } from "bun:test";
import type { RouteEntry } from "@/api/route-registry.ts";
import { buildServerRouteEntries } from "@/api/server-route-entries.ts";

const handler = async () => new Response("ok");
const providerSubscriptionRoutes = {
  list: handler,
  create: handler,
  createCustomProxy: handler,
  usage: handler,
  remainingUsage: handler,
  patch: handler,
  disconnect: handler,
  move: handler,
  reconnect: handler,
  acknowledgeRisk: handler,
  startDeviceFlow: handler,
  getDeviceFlow: handler,
  cancelDeviceFlow: handler,
  eligibility: handler,
  getProvenance: handler,
};

describe("provider subscription route registration", () => {
  test("mounts every frozen API endpoint with UUID-constrained params", () => {
    const entries = buildServerRouteEntries({
      providerSubscriptionRoutes,
      notFoundResponse: handler,
    } as never).filter(Boolean) as RouteEntry[];
    const mounted = entries
      .filter((entry) => entry.id.startsWith("provider-subscriptions."))
      .map((entry) => `${Array.isArray(entry.method) ? entry.method.join("|") : entry.method} ${entry.path}`);
    expect(mounted).toEqual([
      "GET /provider-subscription-accounts",
      "POST /provider-subscription-accounts",
      "GET /provider-subscription-accounts/usage",
      "GET /provider-subscription-accounts/:accountId(uuid)/remaining-usage",
      "PATCH /provider-subscription-accounts/:accountId(uuid)",
      "DELETE /provider-subscription-accounts/:accountId(uuid)",
      "POST /provider-subscription-accounts/:accountId(uuid)/move",
      "POST /provider-subscription-accounts/:accountId(uuid)/reconnect",
      "POST /provider-subscription-accounts/:accountId(uuid)/acknowledge-risk",
      "POST /provider-subscription-custom-proxies",
      "POST /provider-subscription-device-flows",
      "GET /provider-subscription-device-flows/:flowId(uuid)",
      "DELETE /provider-subscription-device-flows/:flowId(uuid)",
      "GET /provider-subscription-eligibility",
      "GET /provider-subscription-provenance/:sessionId(uuid)/:messageId(uuid)",
    ]);
    expect(entries.every((entry) => !entry.id.startsWith("provider-subscriptions.") || entry.access === "auth")).toBe(
      true,
    );
  });
});
