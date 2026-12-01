import { AGENT_TURN_ABORT_REASONS } from "./agent-turn-abort-disposition.ts";

export interface AgentSpendStopPolicyInput {
  trialCeilingRefillsAt: Date | null;
  trialCeilingEndsAt: Date | null;
  stoppedBudget: boolean;
  abortReason: unknown;
  budgetPaused: boolean;
  interruptedBeforeTrial: boolean;
}

export interface AgentSpendStopPolicy {
  trialStopRefillsAt: Date | null;
  trialStopEndsAt: Date | null;
  budgetStopped: boolean;
  interrupted: boolean;
}

/** Classifies the three terminal spend outcomes behind the worker's lifecycle
 * and transcript policy. Keeping this pure makes trial, paid-budget and user
 * stop behavior testable without booting the worker. */
export function resolveAgentSpendStopPolicy(input: AgentSpendStopPolicyInput): AgentSpendStopPolicy {
  const trialStop =
    input.trialCeilingRefillsAt &&
    input.stoppedBudget &&
    (input.abortReason === AGENT_TURN_ABORT_REASONS.TrialDailyUsed ||
      (input.budgetPaused && !input.interruptedBeforeTrial));
  return {
    trialStopRefillsAt: trialStop ? input.trialCeilingRefillsAt : null,
    trialStopEndsAt: trialStop ? input.trialCeilingEndsAt : null,
    budgetStopped: input.stoppedBudget && !input.trialCeilingRefillsAt,
    interrupted: input.interruptedBeforeTrial && !trialStop,
  };
}
