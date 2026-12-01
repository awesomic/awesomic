// Not in the open-source edition. Private source: same path.
// The open-source edition has no agent trial: nobody is eligible, nobody is on one, and the
// billing status reports the "none" state.

/** The fields core callers read. */
export interface AgentTrialStatus {
  state: "eligible" | "active" | "ended" | "none";
  day: number | null;
  daysTotal: number;
  usedPctToday: number | null;
  refillsAt: string | null;
  endsAt: string | null;
  allowanceCents: number | null;
  startedByTaskId: string | null;
  tasksCreated: number | null;
}

export const NO_AGENT_TRIAL_STATUS: AgentTrialStatus = {
  state: "none",
  day: null,
  daysTotal: 0,
  usedPctToday: null,
  refillsAt: null,
  endsAt: null,
  allowanceCents: null,
  startedByTaskId: null,
  tasksCreated: null,
};

export async function agentTrialEligibility(
  _q: unknown,
  _userId: string,
): Promise<{ eligible: boolean; identityKey: string | null }> {
  return { eligible: false, identityKey: null };
}
