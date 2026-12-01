import { AGENT_ACTIVITY_PHASE_THINKING, AGENT_ACTIVITY_PHASE_TOOL } from "../api/agent-session";
import { startedToolPhrase } from "./live-activity";
import { LIVE_AGENT_ACTIVITY_READY, type LiveAgentActivity } from "./live-agent-activity";

export const LIVE_AGENT_READY_LABEL = "Agent ready";
const LIVE_AGENT_THINKING_NOW = "Thinking";

/**
 * The turn Summary's "now" line for a live phase, in the card's own words: a
 * started tool reads exactly as the card reads that tool while its call is open.
 */
export function liveActivityNow(activity: LiveAgentActivity): string {
  switch (activity.phase) {
    case LIVE_AGENT_ACTIVITY_READY:
      return LIVE_AGENT_READY_LABEL;
    case AGENT_ACTIVITY_PHASE_THINKING:
      return LIVE_AGENT_THINKING_NOW;
    case AGENT_ACTIVITY_PHASE_TOOL:
      return startedToolPhrase(activity.toolName);
  }
}

/** The pending row's words: the same line, still under way ("Thinking…"); "Agent ready" is a state, not a step. */
export function liveActivityLabel(activity: LiveAgentActivity): string {
  const now = liveActivityNow(activity);
  return activity.phase === LIVE_AGENT_ACTIVITY_READY ? now : `${now}…`;
}
