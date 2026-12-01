// Not in the open-source edition. Private source: same path.
// Nothing is sold in this edition: nobody is a Free member, so no action is ever disabled for a plan.
export const NEEDS_AGENT_PLAN = "Needs an agent plan";

export type FreePlanState = { free: boolean; isOwner: boolean };

export function resolveFreePlanState(input: {
  status?: unknown;
  bypass?: boolean;
  teamRole: string | null | undefined;
}): FreePlanState {
  return { free: false, isOwner: input.teamRole === "owner" };
}
