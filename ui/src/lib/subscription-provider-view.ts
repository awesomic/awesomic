import type { ProviderSubscriptionProvider, ProviderSubscriptionStatus } from "@/api/provider-subscriptions";
import { isProviderAllowedByTeam, type TeamModelAllowlist } from "./team-model-allowlist";

/**
 * How Your subscriptions shows one provider.
 *
 * - `offered`: the team allows it — the full group, Connect included.
 * - `disconnect_only`: the team blocks it but the person still has a stored
 *   credential for it. The accounts stay visible so they can disconnect them
 *   (the team owner's control over personal provider connections);
 *   nothing that would store or refresh a credential is offered, and the worker
 *   refuses one anyway (`team_provider_blocked`).
 * - `hidden`: blocked and nothing stored, so there is nothing to act on.
 *
 * A provider the person switched off themselves is still `offered`: that toggle
 * is theirs to flip back.
 */
export type SubscriptionProviderView = "offered" | "disconnect_only" | "hidden";

export function subscriptionProviderView(input: {
  allowlist: TeamModelAllowlist;
  provider: ProviderSubscriptionProvider;
  accountStatuses: readonly ProviderSubscriptionStatus[];
}): SubscriptionProviderView {
  if (isProviderAllowedByTeam(input.allowlist, input.provider)) return "offered";
  return input.accountStatuses.some((status) => status !== "revoked") ? "disconnect_only" : "hidden";
}
