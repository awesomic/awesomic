// Not in the open-source edition. Private source: same path.
// Apps run at cost on the instance's own Composio key, which Composio bills directly: nothing is
// resold, so every app action records $0 (no list price, no surcharge, no margin). The usage keys stay.
import type { ConnectKind } from "./app-wire.ts";

export function appCallCostUsd(_connectKind: ConnectKind, _surchargeUsd: number): number {
  return 0;
}

export function appInstantCostUsd(_instantChargeUsd: number, _surchargeUsd: number): number {
  return 0;
}

/** `usage_records.model` of one app action: `composio:call:<toolkit>:<tool slug>`. */
export function appCallUsageModel(toolkit: string, toolSlug: string): string {
  return `composio:call:${toolkit}:${toolSlug}`;
}

/** `usage_records.model` of one Instant Tool call: `composio:instant:<toolkit>:<tool slug>`. */
export function appInstantUsageModel(toolkit: string, toolSlug: string): string {
  return `composio:instant:${toolkit}:${toolSlug}`;
}

/** Ledger occurrence of one Composio execution; the settlement keys the usage row by it. */
export function appCallOccurrenceId(logId: string): string {
  return `composio:${logId}`;
}
