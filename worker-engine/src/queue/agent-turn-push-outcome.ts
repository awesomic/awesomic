import type { PushTerminalOutcome } from "@/agent/session-finalize.ts";
import type { AgentTurnJobPayload } from "./agent-turn-contract.ts";

export interface AgentTurnPushOutcomeInput {
  payload: AgentTurnJobPayload;
  operationalFailure: boolean;
  needsWork: boolean;
  interrupted: boolean;
  queuedContinuation: boolean;
}

/** Server-owned classification; notification cause is never guessed from text. */
export function deriveAgentTurnPushOutcome(input: AgentTurnPushOutcomeInput): PushTerminalOutcome | null {
  if (
    input.payload.scheduledRunExecutionId !== undefined ||
    input.payload.serverPrompt !== undefined ||
    input.payload.serverFollowUp !== undefined ||
    input.interrupted ||
    input.queuedContinuation
  ) {
    return null;
  }
  if (input.needsWork) return "needs_input";
  if (input.operationalFailure) return "failed";
  return "finished";
}
