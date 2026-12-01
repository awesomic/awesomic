import { PROVIDER_AUTH_SOURCES, type ProviderAuthSource } from "../api/provider-auth-contract";
import type { ProviderSubscriptionProvider } from "../api/provider-subscriptions";
import { CREDITS_NAME, HOSTING_COPY } from "./credits-name";

export type RootTurnAuthSource = ProviderAuthSource;
export type RootTurnAuthProvider = ProviderSubscriptionProvider;

const PROVIDER_NAMES: Record<RootTurnAuthProvider, string> = {
  claude: "Claude",
  codex: "Codex",
};

const PROVIDER_APP_NAMES: Record<RootTurnAuthProvider, string> = {
  claude: "Claude Code",
  codex: "Codex",
};

/**
 * `ownAccountLabel` is the label of the connection that ran the turn, which the
 * owner-only provenance lookup returns to the person who sent it; everyone else
 * passes nothing and gets the identity-free copy.
 */
export function providerAuthProvenanceCopy(
  authSource: RootTurnAuthSource | undefined,
  provider: RootTurnAuthProvider | undefined,
  ownAccountLabel?: string | null,
): { label: string; tooltip: string } | null {
  if (!authSource || !provider) return null;
  const providerName = PROVIDER_NAMES[provider];
  if (authSource === PROVIDER_AUTH_SOURCES.userSubscription) {
    const appName = PROVIDER_APP_NAMES[provider];
    return {
      label: ownAccountLabel || `Personal ${providerName} subscription`,
      tooltip: HOSTING_COPY.subscriptionTurnTooltip(appName),
    };
  }
  if (authSource === PROVIDER_AUTH_SOURCES.customProxy) {
    return {
      label: ownAccountLabel || "Your custom proxy",
      tooltip: HOSTING_COPY.proxyTurnTooltip(providerName),
    };
  }
  return {
    label: CREDITS_NAME,
    tooltip: HOSTING_COPY.studioTurnTooltip(providerName),
  };
}
