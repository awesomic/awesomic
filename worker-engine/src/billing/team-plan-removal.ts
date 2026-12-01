// Not in the open-source edition. Private source: same path.
// No team plans in this edition: core never schedules a removed member's plan change (its
// `teamPlans` dependency is absent); the reason names are kept for the call site.
export const REMOVAL_REASONS = {
  member_removed: "member_removed",
  account_deleted: "account_deleted",
} as const;

export type MemberRemovalOutcome = any;
