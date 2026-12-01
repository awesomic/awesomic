import {
  PROVIDER_SUBSCRIPTION_ERROR_COPY,
  type ProviderAuthSource,
  type ProviderSubscriptionErrorCode,
  type ProviderSubscriptionProvider,
} from "@/integrations/provider-subscription-contract.ts";
import type { ProviderAuthSelectionMetrics } from "./selection.ts";

type ProviderCounter = Record<ProviderSubscriptionProvider, number>;
type FailureCounter = Record<ProviderSubscriptionErrorCode, ProviderCounter>;

export interface ProviderAuthMetricsSnapshot {
  selection_success_count: ProviderCounter;
  selection_fallback_count: ProviderCounter;
  auth_failure_count: FailureCounter;
  codex_refresh_cas_conflict_count: number;
  reconnect_count: ProviderCounter;
  disconnect_count: ProviderCounter;
  active_revoke_count: ProviderCounter;
}

function providerCounter(): ProviderCounter {
  return { claude: 0, codex: 0 };
}

function failureCounter(): FailureCounter {
  return Object.fromEntries(
    Object.keys(PROVIDER_SUBSCRIPTION_ERROR_COPY).map((code) => [code, providerCounter()]),
  ) as FailureCounter;
}

function emptySnapshot(): ProviderAuthMetricsSnapshot {
  return {
    selection_success_count: providerCounter(),
    selection_fallback_count: providerCounter(),
    auth_failure_count: failureCounter(),
    codex_refresh_cas_conflict_count: 0,
    reconnect_count: providerCounter(),
    disconnect_count: providerCounter(),
    active_revoke_count: providerCounter(),
  };
}

let counters = emptySnapshot();

function isProvider(value: string | undefined): value is ProviderSubscriptionProvider {
  return value === "claude" || value === "codex";
}

function isAuthSource(value: string | undefined): value is ProviderAuthSource {
  return value === "user_subscription" || value === "custom_proxy" || value === "studio";
}

export const providerAuthSelectionMetrics: ProviderAuthSelectionMetrics = {
  increment(name, labels) {
    if (name !== "provider_auth_selection_total") return;
    const provider = labels.provider;
    const source = labels.source;
    if (!isProvider(provider) || !isAuthSource(source)) return;
    const counter = source === "studio" ? counters.selection_fallback_count : counters.selection_success_count;
    counter[provider] += 1;
  },
};

export function recordProviderAuthFailure(
  provider: ProviderSubscriptionProvider,
  code: ProviderSubscriptionErrorCode,
): void {
  counters.auth_failure_count[code][provider] += 1;
}

export function recordProviderAuthRefreshCasConflict(): void {
  counters.codex_refresh_cas_conflict_count += 1;
}

export function recordProviderAuthReconnect(provider: ProviderSubscriptionProvider): void {
  counters.reconnect_count[provider] += 1;
}

export function recordProviderAuthDisconnect(provider: ProviderSubscriptionProvider): void {
  counters.disconnect_count[provider] += 1;
}

export function recordProviderAuthActiveRevoke(provider: ProviderSubscriptionProvider, turnCount = 1): void {
  if (!Number.isFinite(turnCount) || turnCount <= 0) return;
  counters.active_revoke_count[provider] += Math.floor(turnCount);
}

export function getProviderAuthMetrics(): ProviderAuthMetricsSnapshot {
  return {
    ...counters,
    selection_success_count: { ...counters.selection_success_count },
    selection_fallback_count: { ...counters.selection_fallback_count },
    auth_failure_count: Object.fromEntries(
      Object.entries(counters.auth_failure_count).map(([code, value]) => [code, { ...value }]),
    ) as FailureCounter,
    reconnect_count: { ...counters.reconnect_count },
    disconnect_count: { ...counters.disconnect_count },
    active_revoke_count: { ...counters.active_revoke_count },
  };
}

export function resetProviderAuthMetricsForTest(): void {
  counters = emptySnapshot();
}
