// Relative import keeps this pure helper's Bun test dependency chain independent
// of the Vite-only `@/` alias.
import {
  AGENT_SESSION_COMPACTING_STATUS,
  type AgentEventEnvelope,
  type AgentSessionStatus,
} from "../api/agent-session";

const STATUS_LABELS: Record<AgentSessionStatus, string> = {
  queued: "Waiting to start",
  running: "Working",
  compacting: "Compacting context",
  awaiting_user: "Needs your input",
  idle: "Finished",
  interrupted: "Paused",
  error: "Failed",
  archived: "Archived",
};

export interface AgentSessionDisplayState {
  status: AgentSessionStatus | null;
  label: string;
  isBusy: boolean;
  isAgentTurnBusy: boolean;
  isComposerDisabled: boolean;
  isSettled: boolean;
  isRunning: boolean;
  needsUserInput: boolean;
}

/** Shown instead of a busy label once the event stream is gone for good. */
const STREAM_TERMINATED_LABEL = "Disconnected";

export interface QuestionResumeState {
  hasPendingQuestion: boolean;
  answerSavedAwaitingResume: boolean;
}

/** Derive the question/resume overlay from the durable, seq-ordered transcript. */
export function deriveQuestionResumeState(envelopes: readonly AgentEventEnvelope[]): QuestionResumeState {
  const { openQuestions, latestAnswerIndex, latestRunningIndex } = scanQuestions(envelopes);
  const hasPendingQuestion = openQuestions.size > 0;
  return {
    hasPendingQuestion,
    answerSavedAwaitingResume: !hasPendingQuestion && latestAnswerIndex > latestRunningIndex,
  };
}

/** The newest question still waiting on the user, or null; the chat pins it at its tail. */
export function findOpenQuestionEnvelope(envelopes: readonly AgentEventEnvelope[]): AgentEventEnvelope | null {
  return Array.from(scanQuestions(envelopes).openQuestions.values()).at(-1) ?? null;
}

function scanQuestions(envelopes: readonly AgentEventEnvelope[]): {
  openQuestions: Map<string, AgentEventEnvelope>;
  latestAnswerIndex: number;
  latestRunningIndex: number;
} {
  const openQuestions = new Map<string, AgentEventEnvelope>();
  let latestAnswerIndex = -1;
  let latestRunningIndex = -1;

  for (const [index, envelope] of envelopes.entries()) {
    const payload = envelope.content;
    if (payload.type === "agent_question") {
      openQuestions.delete(payload.questionId);
      if (payload.status === "pending") openQuestions.set(payload.questionId, envelope);
    } else if (payload.type === "agent_answer") {
      // An answer is itself a newer user turn: it settles its own question and
      // supersedes any older one still open, like the server's later-turn rule.
      for (const [questionId, question] of openQuestions) {
        if (questionId === payload.questionId || envelope.seq > question.seq) openQuestions.delete(questionId);
      }
      latestAnswerIndex = index;
    } else if (payload.type === "message" && payload.role === "user" && envelope.subagentId === null) {
      for (const [questionId, question] of openQuestions) {
        if (envelope.seq > question.seq) openQuestions.delete(questionId);
      }
    } else if (payload.type === "lifecycle" && payload.status === "running") {
      latestRunningIndex = index;
    }
  }

  return { openQuestions, latestAnswerIndex, latestRunningIndex };
}

export function resolveAgentSessionDisplayState(input: {
  fallbackStatus: AgentSessionStatus | null;
  sessionStatus: AgentSessionStatus | null;
  initialStatus: AgentSessionStatus | null;
  localCompacting?: boolean;
  /**
   * The event stream terminated for good — expired sign-in, removed chat, or a
   * connection that never came back. No further lifecycle envelope can arrive,
   * so the last busy status is stale by construction. Without this the badge
   * spins on "Working" forever and users report it as a stuck generation.
   */
  streamTerminated?: boolean;
  hasPendingQuestion?: boolean;
  answerSavedAwaitingResume?: boolean;
}): AgentSessionDisplayState {
  // useStuckSessionFallback only returns a terminal status after confirming
  // that the live SSE stream is stale. Treat that result as authoritative;
  // sessionStatus may still contain the old queued/running lifecycle that made
  // the fallback necessary.
  const lifecycleStatus = input.localCompacting
    ? AGENT_SESSION_COMPACTING_STATUS
    : (input.fallbackStatus ?? input.sessionStatus ?? input.initialStatus);
  const status =
    input.hasPendingQuestion &&
    (lifecycleStatus === null || lifecycleStatus === "queued" || lifecycleStatus === "running")
      ? "awaiting_user"
      : lifecycleStatus;
  // Kept out of `status` on purpose: the underlying lifecycle stays honest, so
  // a reconnect that clears the failure restores the real badge by itself.
  const streamTerminated = input.streamTerminated === true;
  const isAgentTurnBusy = !streamTerminated && (status === "queued" || status === "running");
  const isBusy = isAgentTurnBusy || (!streamTerminated && status === "compacting");
  const needsUserInput = !streamTerminated && status === "awaiting_user";

  return {
    status,
    label: streamTerminated
      ? STREAM_TERMINATED_LABEL
      : status === "queued" && input.answerSavedAwaitingResume
        ? "Waiting to resume"
        : status === null
          ? "Loading"
          : STATUS_LABELS[status],
    isBusy,
    isAgentTurnBusy,
    // Sending into a dead stream cannot surface a reply, so the composer stays
    // locked until the user acts on the recovery alert.
    isComposerDisabled: streamTerminated || status === "compacting" || needsUserInput,
    isSettled: status !== null && !isBusy,
    isRunning: !streamTerminated && status === "running",
    needsUserInput,
  };
}
