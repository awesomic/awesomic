// Not in the open-source edition. Private source: same path.
/** The open-source edition has no per-member plans: every team uses the shared model. */
export function isPlanPerMember(_team: { plan_per_member?: boolean | null } | null | undefined): boolean {
  return false;
}

export const NEW_TEAM_IS_PLAN_PER_MEMBER = false;
