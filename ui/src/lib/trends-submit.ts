import { useAuthStore } from "@/stores/auth-store";
import { type FeatureFlagTeam, isFeatureEnabled } from "./feature-flags";

/**
 * Team flag an app admin sets on Admin → Teams; without it the server refuses
 * every Trends submission write, so the UI hides the ways to submit or edit.
 */
export const TRENDS_SUBMIT_TEAM_FLAG = "trends_submit";

export function canSubmitToTrends(user: FeatureFlagTeam | null | undefined): boolean {
  // The API client camelCases JSONB keys too, so the live payload says `trendsSubmit`.
  return isFeatureEnabled(user, TRENDS_SUBMIT_TEAM_FLAG) || isFeatureEnabled(user, "trendsSubmit");
}

export function useTrendsSubmitEnabled(): boolean {
  const user = useAuthStore((s) => s.user);
  return canSubmitToTrends(user);
}
