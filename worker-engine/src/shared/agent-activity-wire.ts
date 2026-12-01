/**
 * The `agent.activity` chat side event: the model started thinking, or started
 * calling a tool. Live-only and never persisted; the durable `thinking` /
 * `tool_use` rows stay the replay source of truth. It carries only the phase
 * and a tool's name — never text or tool input — and the signed turn it belongs
 * to, so a late event from a finished turn can never paint the next one.
 *
 * Dependency-free on purpose: `ui/src/api/__tests__/agent-activity-wire.test.ts`
 * runs this builder through the browser's parser, and
 * `__tests__/agent-activity-wire.test.ts` pins the wire literals on this side.
 */
export const AGENT_ACTIVITY_EVENT = "agent.activity" as const;
export const AGENT_ACTIVITY_PHASE_THINKING = "thinking" as const;
export const AGENT_ACTIVITY_PHASE_TOOL = "tool" as const;

/** What the model is doing right now. */
export type AgentActivity =
  | { phase: typeof AGENT_ACTIVITY_PHASE_THINKING }
  | { phase: typeof AGENT_ACTIVITY_PHASE_TOOL; toolName: string };

/** Which turn a live phase belongs to: the session, and the turn's id (its user message id). */
export interface AgentActivityScope {
  sessionId: string;
  turnId: string;
}

/** Wire payload of `AGENT_ACTIVITY_EVENT`, snake_case like every API payload. */
export type AgentActivityEnvelope =
  | {
      type: typeof AGENT_ACTIVITY_EVENT;
      session_id: string;
      turn_id: string;
      phase: typeof AGENT_ACTIVITY_PHASE_THINKING;
    }
  | {
      type: typeof AGENT_ACTIVITY_EVENT;
      session_id: string;
      turn_id: string;
      phase: typeof AGENT_ACTIVITY_PHASE_TOOL;
      tool_name: string;
    };

/** The side event for one live phase, in the `{ type, payload }` shape the chat side channel carries. */
export function agentActivitySideEvent(
  scope: AgentActivityScope,
  activity: AgentActivity,
): { type: typeof AGENT_ACTIVITY_EVENT; payload: AgentActivityEnvelope } {
  const base = { type: AGENT_ACTIVITY_EVENT, session_id: scope.sessionId, turn_id: scope.turnId } as const;
  return {
    type: AGENT_ACTIVITY_EVENT,
    payload:
      activity.phase === AGENT_ACTIVITY_PHASE_TOOL
        ? { ...base, phase: activity.phase, tool_name: activity.toolName }
        : { ...base, phase: activity.phase },
  };
}
