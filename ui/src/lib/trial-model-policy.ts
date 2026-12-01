// Not in the open-source edition. Private source: same path.
// No free trial in this edition: there is never a trial policy, every model and tier is allowed,
// and the saved model and tier are sent as they are.

import type { TrialModelPolicy } from "../api/billing";
import { type AgentModelId, type AgentReasoningEffort, effectiveAgentReasoningEffort } from "./agent-models";

export type { TrialModelPolicy };

export function currentTrialModelPolicy(): TrialModelPolicy | null {
  return null;
}

export function useTrialModelPolicy(): TrialModelPolicy | null {
  return null;
}

export function isTrialLockedEffort(_policy: unknown, _effort: AgentReasoningEffort): boolean {
  return false;
}

export function trialAgentReasoningEffort(
  _policy: unknown,
  model: AgentModelId,
  effort: AgentReasoningEffort,
): AgentReasoningEffort {
  return effectiveAgentReasoningEffort(model, effort);
}

export function trialTaskModel(_policy: unknown, model: AgentModelId): { model: AgentModelId; switched: boolean } {
  return { model, switched: false };
}

export function trialModelSwitchNote(_model: AgentModelId): string {
  return "";
}
