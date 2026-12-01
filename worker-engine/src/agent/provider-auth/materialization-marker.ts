import type { ProviderSubscriptionProvider } from "@/integrations/provider-subscription-contract.ts";
import { isRunnerRuntimeProvider, type RuntimeBackendKind } from "@/runtime/runtime-wire.ts";

export const PROVIDER_AUTH_MATERIALIZATION_MARKER_VERSION = 1;
export const PROVIDER_AUTH_MATERIALIZATION_MARKER_FILE = "owner.json";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface ProviderAuthMaterializationMarker {
  version: typeof PROVIDER_AUTH_MATERIALIZATION_MARKER_VERSION;
  generation: string;
  selectionId: string;
  accountId: string;
  authEpoch: string;
  provider: ProviderSubscriptionProvider;
  runtimeKind: RuntimeBackendKind;
}

export function parseProviderAuthMaterializationMarker(value: unknown): ProviderAuthMaterializationMarker | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const marker = value as Record<string, unknown>;
  if (
    marker.version !== PROVIDER_AUTH_MATERIALIZATION_MARKER_VERSION ||
    typeof marker.generation !== "string" ||
    !UUID_PATTERN.test(marker.generation) ||
    typeof marker.selectionId !== "string" ||
    !UUID_PATTERN.test(marker.selectionId) ||
    typeof marker.accountId !== "string" ||
    !UUID_PATTERN.test(marker.accountId) ||
    typeof marker.authEpoch !== "string" ||
    !UUID_PATTERN.test(marker.authEpoch) ||
    (marker.provider !== "claude" && marker.provider !== "codex") ||
    (marker.runtimeKind !== "host" && marker.runtimeKind !== "vercel" && !isRunnerRuntimeProvider(marker.runtimeKind))
  ) {
    return null;
  }
  return {
    version: PROVIDER_AUTH_MATERIALIZATION_MARKER_VERSION,
    generation: marker.generation,
    selectionId: marker.selectionId,
    accountId: marker.accountId,
    authEpoch: marker.authEpoch,
    provider: marker.provider,
    runtimeKind: marker.runtimeKind,
  };
}

export function serializeProviderAuthMaterializationMarker(marker: ProviderAuthMaterializationMarker): string {
  return JSON.stringify(marker);
}
