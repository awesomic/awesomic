// Not in the open-source edition. Private source: same path.
/** Never reached here (no quota in the open-source edition); a plain sentence if it ever is. */
export function memberQuotaMessage(blockReason: unknown, _renewalAt: string | null): string | null {
  return blockReason == null ? null : "Your usage budget is used up.";
}

/** No team subscription exists in this edition, so no team status grants a plan. */
export const PLAN_GRANTING_TEAM_STATUSES: readonly string[] = [];

/** No member holds a paid tier in this edition. */
export const PAID_TIERS: readonly string[] = [];
