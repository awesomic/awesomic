import { type FeatureFlagTeam, isFeatureEnabled } from "./feature-flags";
export function isChatV1Enabled(team: FeatureFlagTeam | null | undefined): boolean {
  // The auth wire camelCases JSONB keys, so the team flag arrives as `chatV1`.
  return isFeatureEnabled(team, "chat_v1") || isFeatureEnabled(team, "chatV1");
}
