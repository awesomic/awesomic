export function resolveAgentTurnStartedAtMs({
  sentAtMs,
  userCreatedAt,
  fallbackStartedAtMs,
}: {
  sentAtMs?: number | null | undefined;
  userCreatedAt?: string | undefined;
  fallbackStartedAtMs?: number | null | undefined;
}): number | null {
  if (typeof sentAtMs === "number" && Number.isFinite(sentAtMs)) return sentAtMs;
  if (userCreatedAt) {
    const userCreatedAtMs = Date.parse(userCreatedAt);
    if (Number.isFinite(userCreatedAtMs)) return userCreatedAtMs;
  }
  return typeof fallbackStartedAtMs === "number" && Number.isFinite(fallbackStartedAtMs) ? fallbackStartedAtMs : null;
}
