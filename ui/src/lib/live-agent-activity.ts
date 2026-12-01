import {
  AGENT_ACTIVITY_PHASE_THINKING,
  AGENT_ACTIVITY_PHASE_TOOL,
  type AgentActivityEvent,
  type AgentEventEnvelope,
} from "../api/agent-session";
import { isVisibleAgentProgressEnvelope } from "./instant-read-boot";

/** The agent's CLI is up (its init row landed) but the model has not started a block yet. */
export const LIVE_AGENT_ACTIVITY_READY = "ready" as const;

/**
 * What the agent is doing by the live stream, newer than every durable row of
 * its turn. Live-only: never cached; cleared by the next row that shows real
 * progress, by a new user message, and when the turn stops running. Its words
 * live in `live-agent-activity-label.ts`, which the store never imports.
 */
export type LiveAgentActivity =
  | { phase: typeof LIVE_AGENT_ACTIVITY_READY }
  | { phase: typeof AGENT_ACTIVITY_PHASE_THINKING }
  | {
      phase: typeof AGENT_ACTIVITY_PHASE_TOOL;
      toolName: string;
      /** When this page received the tool's start (`Date.now()` ms); see `LIVE_TOOL_PHASE_PRECEDING_ROW_GRACE_MS`. */
      receivedAtMs: number;
    };

/**
 * How long after a tool phase arrives a durable thinking or assistant-text row
 * still counts as the block written before that tool. Measured with real
 * Claude through the broker: the CLI persists the preceding block 4–12 ms after
 * the page receives the tool's start. 1.5 s leaves two orders of magnitude for
 * a loaded worker, database, and SSE hop; a text row later than that is newer
 * than the tool (say, the final answer after a cut tool stream and a text-only
 * retry) and clears the tool phase like any other row.
 */
export const LIVE_TOOL_PHASE_PRECEDING_ROW_GRACE_MS = 1_500;

export function liveActivityFromEvent(event: AgentActivityEvent, receivedAtMs: number): LiveAgentActivity {
  return event.phase === AGENT_ACTIVITY_PHASE_TOOL
    ? { phase: AGENT_ACTIVITY_PHASE_TOOL, toolName: event.toolName, receivedAtMs }
    : { phase: AGENT_ACTIVITY_PHASE_THINKING };
}

/**
 * Whether `turnId` names the turn running now. The worker signs a turn's
 * sandbox token with the id of the row that started it, and the broker stamps
 * every live phase with that id. A turn starts at a root user message, or at a
 * root `agent_answer` when an answer resumes a turn that had already ended
 * (`api/routes/agent-question.ts` queues the answer's id). An answer taken while
 * the turn is still live keeps the original id, so the newest user message and
 * every answer after it are accepted; anything older is another turn. A
 * Studio-cut continuation persists its queued user message under its own turn
 * id (`persistQueuedUserMessage`), so it starts at a user message like any turn.
 */
export function isLiveTurnId(envelopes: readonly AgentEventEnvelope[], turnId: string): boolean {
  for (let index = envelopes.length - 1; index >= 0; index -= 1) {
    const envelope = envelopes[index];
    if (!envelope || envelope.subagentId) continue;
    if (envelope.content.type === "agent_answer" && envelope.id === turnId) return true;
    if (envelope.content.type === "message" && envelope.content.role === "user") return envelope.id === turnId;
  }
  return false;
}

/** Same phase and tool; when a tool phase arrived does not make it a different phase. */
export function sameLiveActivity(a: LiveAgentActivity | null, b: LiveAgentActivity | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.phase !== b.phase) return false;
  return a.phase !== AGENT_ACTIVITY_PHASE_TOOL || a.toolName === (b as { toolName: string }).toolName;
}

/**
 * Lifecycle statuses during which a live phase stays on screen. Every other
 * status (idle, error, interrupted, queued, awaiting_user, compacting, archived,
 * and any status added later) clears it: the turn is not visibly working.
 */
const LIVE_ACTIVITY_LIFECYCLE_STATUSES: ReadonlySet<string> = new Set(["running"]);

/**
 * The live phase after a batch of newly accepted durable envelopes. A replayed
 * envelope the store already holds never reaches this, so an old `idle` row on
 * reconnect cannot wipe the phase of the turn that is running now.
 *
 * What clears it, row by row:
 * - a root user message, or any lifecycle status but `running`: everything;
 * - a durable `thinking` row or assistant text: "ready" and "thinking", and a
 *   tool phase only once `LIVE_TOOL_PHASE_PRECEDING_ROW_GRACE_MS` has passed
 *   since it arrived. The CLI writes a finished block a few milliseconds after
 *   the next block (a tool) has started streaming, so a thinking or text row
 *   inside that window is the block before the tool and must not wipe the tool's
 *   phase while its input streams for seconds; a later one is newer news;
 * - every other visible-progress row (`tool_use`, `tool_result`, file writes,
 *   agents, questions, errors, compaction, model fallback, tool summaries, the
 *   reconnect wait): everything, tool phase included.
 */
export function settleLiveActivity(
  current: LiveAgentActivity | null,
  accepted: readonly AgentEventEnvelope[],
  nowMs: number = Date.now(),
): LiveAgentActivity | null {
  let next = current;
  for (const envelope of accepted) {
    const payload = envelope.content;
    if (payload.type === "message" && payload.role === "user") {
      next = null;
    } else if (payload.type === "lifecycle" && !payload.providerReconnect) {
      if (!LIVE_ACTIVITY_LIFECYCLE_STATUSES.has(payload.status)) next = null;
      // The CLI's own init row: the agent is up. A phase the model already
      // reported is newer news, so it is never downgraded to "ready".
      else if (payload.providerInit && next === null) next = { phase: LIVE_AGENT_ACTIVITY_READY };
    } else if (payload.type === "thinking" || (payload.type === "message" && payload.role === "assistant")) {
      const precedesTool =
        next?.phase === AGENT_ACTIVITY_PHASE_TOOL &&
        nowMs - next.receivedAtMs <= LIVE_TOOL_PHASE_PRECEDING_ROW_GRACE_MS;
      if (!precedesTool) next = null;
    } else if (isVisibleAgentProgressEnvelope(envelope)) {
      next = null;
    }
  }
  return sameLiveActivity(next, current) ? current : next;
}
