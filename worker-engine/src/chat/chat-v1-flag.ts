/** Team-scoped rollout; absent or malformed flags always keep chat v1 off. */
export const CHAT_V1_TEAM_FLAG = "chat_v1";
export function isChatV1Enabled(teamFlags: unknown): boolean {
  if (teamFlags === null || typeof teamFlags !== "object" || Array.isArray(teamFlags)) return false;
  const value = (teamFlags as Record<string, unknown>)[CHAT_V1_TEAM_FLAG];
  return value === true || value === "true";
}
