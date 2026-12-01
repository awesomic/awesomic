import type { AgentEventEnvelope, AgentInterruptReason, AgentSessionStatus } from "../api/agent-session";
import { AgentNames } from "./display-paths";

export interface ReportedBackgroundTask {
  subagentId: string;
  description: string;
  startedAt: string;
  startedAtMs: number | null;
  envelope: AgentEventEnvelope;
}

export interface ReportedBackgroundWork {
  activeTasks: readonly ReportedBackgroundTask[];
  /** The lifecycle row that ended the turn, and how many reported tasks it stopped. */
  stoppedAtTurnEnd: { envelope: AgentEventEnvelope; stoppedCount: number } | null;
}

/**
 * Lifecycle statuses that end a turn's provider run, and with it any
 * background work that run started: a finished turn, a question, a Stop (or a
 * worker restart), and a failure all end the process the tasks lived in.
 */
const TURN_END_STATUSES: ReadonlySet<AgentSessionStatus> = new Set(["awaiting_user", "idle", "interrupted", "error"]);

/**
 * The one note desktop and mobile show for background work a turn's end
 * stopped, naming how the turn ended and the one thing to do.
 *
 * After a worker restart Studio usually queues its own continuation turn, and a
 * message the person sends first would replace it, so that note asks for a
 * restart only if Studio does not continue: the lifecycle row cannot tell
 * whether a continuation was queued (a scheduled run, a second restart, a Stop
 * during the drain or an exhausted balance are not continued). When one runs,
 * its own row says so. An `interrupted` row with no reason is a Stop or a pause,
 * which the person may have wanted, so that note asks only if the work is still
 * needed.
 */
/** How a Studio cut ended the turn, in the note's words. */
const STUDIO_CUT_WHEN: Readonly<Record<AgentInterruptReason, string>> = {
  worker_restart: "when Studio restarted",
  project_vm_session_limit: "when the project computer restarted",
  unknown: "when Studio interrupted this turn",
};

export function backgroundWorkStoppedNote(stopped: NonNullable<ReportedBackgroundWork["stoppedAtTurnEnd"]>): string {
  const one = stopped.stoppedCount === 1;
  const them = one ? "it" : "them";
  const lead = `${stopped.stoppedCount} background ${one ? "task was" : "tasks were"} stopped`;
  const payload = stopped.envelope.content;
  const status = payload.type === "lifecycle" ? payload.status : null;
  if (payload.type === "lifecycle" && payload.interruptReason !== undefined) {
    return `${lead} ${STUDIO_CUT_WHEN[payload.interruptReason]}. If Studio does not continue the request on its own, ask the agent to start ${them} again.`;
  }
  if (status === "interrupted") {
    return `${lead} along with this turn. If you still need ${them}, ask the agent to start ${them} again.`;
  }
  const how = status === "error" ? "when this turn failed" : "when this turn ended";
  return `${lead} ${how}. Ask the agent to start ${them} again.`;
}

/**
 * Projects provider-reported background edges without inventing process state.
 * A terminal turn lifecycle clears unmatched starts because cleanup has already
 * happened before that lifecycle is published.
 *
 * Turn end is read from the lifecycle status alone. The one non-terminal
 * `awaiting_user` row is the waiting row a question commits right after its
 * `agent_question` (the turn's background work is still running then); any
 * other `awaiting_user`, `idle`, `interrupted` or `error` row is the settled
 * end of the turn, and the tasks still open then were stopped with it.
 */
export function deriveReportedBackgroundWork(
  envelopes: readonly AgentEventEnvelope[],
  resolvedStatus: AgentSessionStatus | null,
): ReportedBackgroundWork {
  const activeById = new Map<string, ReportedBackgroundTask>();
  const terminalIds = new Set<string>();
  let stoppedAtTurnEnd: ReportedBackgroundWork["stoppedAtTurnEnd"] = null;
  let latestLifecycleStatus: AgentSessionStatus | null = null;
  let questionWaitRowPending = false;

  const agentNames = new AgentNames();

  for (const envelope of envelopes) {
    const payload = envelope.content;
    if (payload.type === "tool_use") {
      agentNames.noteToolUse(payload.toolName, payload.toolUseId, payload.input);
      continue;
    }
    if (payload.type === "sub_agent") {
      // Named on every event, so unnamed agents are numbered as every other surface numbers them.
      const description = agentNames.name(payload.subagentId, payload.agentName);
      if (payload.kind === "started") {
        if (terminalIds.has(payload.subagentId) || activeById.has(payload.subagentId)) continue;
        const parsedStartedAt = Date.parse(envelope.createdAt);
        activeById.set(payload.subagentId, {
          subagentId: payload.subagentId,
          description,
          startedAt: envelope.createdAt,
          startedAtMs: Number.isFinite(parsedStartedAt) ? parsedStartedAt : null,
          envelope,
        });
      } else {
        terminalIds.add(payload.subagentId);
        activeById.delete(payload.subagentId);
      }
      continue;
    }

    if (payload.type === "agent_question") {
      questionWaitRowPending = true;
      continue;
    }
    if (payload.type !== "lifecycle") continue;
    latestLifecycleStatus = payload.status;
    if (payload.status === "awaiting_user" && questionWaitRowPending) {
      questionWaitRowPending = false;
      continue;
    }
    if (!TURN_END_STATUSES.has(payload.status)) continue;
    if (activeById.size > 0) stoppedAtTurnEnd = { envelope, stoppedCount: activeById.size };
    activeById.clear();
  }

  const effectiveStatus = resolvedStatus ?? latestLifecycleStatus;

  return {
    activeTasks: effectiveStatus === "running" ? [...activeById.values()] : [],
    stoppedAtTurnEnd,
  };
}

export function formatReportedBackgroundWorkAge(startedAt: string, nowMs: number): string {
  const startedAtMs = Date.parse(startedAt);
  if (!Number.isFinite(startedAtMs)) return "just started";
  const elapsedMinutes = Math.floor(Math.max(0, nowMs - startedAtMs) / 60_000);
  if (elapsedMinutes < 1) return "just started";
  if (elapsedMinutes < 60) return `${elapsedMinutes}m`;
  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) return `${elapsedHours}h`;
  return `${Math.floor(elapsedHours / 24)}d`;
}
