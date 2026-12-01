// Not in the open-source edition. Private source: same path.
// No free trial in this edition: the composer is never paused for one, no "trial started" note,
// and nothing is re-read on trial transitions.
import type { TrialDailyUsed } from "./task-billing-hold";

// biome-ignore lint/suspicious/noExplicitAny: hidden type (edition stub rule 3).
export type TrialStartedNotice = any;

export function useTrialDailyUsed(_status: unknown, _refetch: () => void): TrialDailyUsed | null {
  return null;
}

export function trialStartedNotice(_input: unknown): TrialStartedNotice | null {
  return null;
}

export function useRefreshEligibleTrialStatus(
  _status: unknown,
  _refetch: () => void,
  _taskId: string | null,
  _turnStarted: boolean,
): void {}

export function useRefreshOnTrialStop(_envelopes: readonly unknown[], _refetch: () => void): void {}
