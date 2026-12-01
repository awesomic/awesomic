// Not in the open-source edition. Private source: same path.
// A self-hosted instance has no Awesomic billing surface.
export function billingVisibleForMode(_mode: unknown): boolean {
  return false;
}

/** Only Usage is left in that settings group. */
export const PLANS_GROUP_LABEL = "Usage";
