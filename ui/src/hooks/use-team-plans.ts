// Not in the open-source edition. Private source: same path.
// No team plans in this edition: every reader gets the "not on per-member plans" answer.
export type TeamPlansResult =
  | { readonly state: "loading" | "off" | "error"; readonly view: null }
  | { readonly state: "ready"; readonly view: { readonly members: readonly any[]; readonly subscription: any } };
export type TeamPlans = TeamPlansResult & { reload: () => void };

const OFF: TeamPlans = { state: "off", view: null, reload: () => {} };

export function useTeamPlans(_options?: { enabled?: boolean; sharedFor?: string | null }): TeamPlans {
  return OFF;
}
