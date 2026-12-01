// Not in the open-source edition. Private source: same path.
// The open-source edition has no agent trial: nobody runs under a trial policy, so every door
// passes the request through unchanged and the team's own allowlist is the only restriction.
import type { AgentProviderId, StudioEffort } from "./types.ts";

/** The fields core callers read. */
export interface TrialModelPolicy {
  readonly models: readonly string[];
  readonly maxEffort: StudioEffort;
  readonly defaultEffort: StudioEffort;
}

/** Never applied: `readTrialModelPolicy` always answers null and `trialPersonNarrowsSql` is always false. */
export const TRIAL_MODEL_POLICY: TrialModelPolicy = { models: [], maxEffort: "medium", defaultEffort: "medium" };

export const TRIAL_EFFORT_REFUSAL = "This reasoning tier is not available";

export async function readTrialModelPolicy(
  _pool: unknown,
  _userId: string | null,
  _startsTrial = false,
): Promise<TrialModelPolicy | null> {
  return null;
}

/**
 * Always false, but it still names the paid-tiers parameter: every caller binds that array, and a
 * statement that never references a bound parameter is rejected by Postgres.
 */
export function trialPersonNarrowsSql(_userIdExpression: string, paidTiersParameter: number): string {
  return `(FALSE AND $${paidTiersParameter}::text[] IS NOT NULL)`;
}

export function admitTrialEffort(
  _policy: TrialModelPolicy | null,
  _model: string,
  effort: StudioEffort | undefined,
): StudioEffort | undefined {
  return effort;
}

export function fitDerivedEffortToTrial(
  _policy: TrialModelPolicy | null,
  _model: string,
  effort: StudioEffort | undefined,
): StudioEffort | undefined {
  return effort;
}

export function fitSavedRequestToTrial(
  _policy: TrialModelPolicy | null,
  request: { provider: AgentProviderId; model?: string; reasoningEffort?: StudioEffort },
): { provider: AgentProviderId; model?: string; reasoningEffort?: StudioEffort; refitted: boolean } {
  return { ...request, refitted: false };
}
