import { useCallback, useEffect, useState } from "react";
import type { AgentEventEnvelope, AgentSessionStatus, PromptAttachment } from "../api/agent-session";
import { resolveAgentSessionDisplayState } from "./agent-session-display-state";
import { resolveAgentTurnStartedAtMs } from "./agent-turn-timing";

interface ComposerRunningStatusInput {
  isTurnActive: boolean;
  runningStartedAtMs: number | null;
}

interface ComposerRunningDisplayState {
  isAgentTurnBusy: boolean;
  /**
   * The lifecycle the badge and breadcrumb already read. The composer timer
   * needs it too: "queued" and "running" are both busy, and only this tells
   * them apart.
   */
  status?: AgentSessionStatus | null;
}

export type TurnSubmissionStateChange = (startedAtMs: number, active: boolean) => void;

export interface AgentPromptSentResult {
  sessionId: string;
  messageId: string;
  content: string;
  queued: boolean;
  attachments: PromptAttachment[];
  idempotencyKey?: string;
  sentAtMs?: number;
}

export function nextOptimisticTurnStartedAtMs(
  current: number | null,
  submittedAtMs: number,
  active: boolean,
): number | null {
  return active ? submittedAtMs : current === submittedAtMs ? null : current;
}

export async function trackTurnSubmission<T>(
  startedAtMs: number,
  onStateChange: TurnSubmissionStateChange | undefined,
  submit: () => Promise<T | null>,
): Promise<T> {
  onStateChange?.(startedAtMs, true);
  try {
    const result = await submit();
    if (result === null) throw new Error("No task is available for this message.");
    return result;
  } catch (error) {
    onStateChange?.(startedAtMs, false);
    throw error;
  }
}

export function resolveComposerRunningStartedAtMs(
  envelopes: readonly AgentEventEnvelope[],
  sentRequests: ReadonlyMap<string, { sentAtMs: number }>,
): number | null {
  let latestUser: AgentEventEnvelope | null = null;
  let latestRunning: AgentEventEnvelope | null = null;
  for (const envelope of envelopes) {
    if (
      envelope.content.type === "message" &&
      envelope.content.role === "user" &&
      (!latestUser || envelope.seq > latestUser.seq)
    ) {
      latestUser = envelope;
    }
    if (
      envelope.content.type === "lifecycle" &&
      envelope.content.status === "running" &&
      (!latestRunning || envelope.seq > latestRunning.seq)
    ) {
      latestRunning = envelope;
    }
  }

  return resolveAgentTurnStartedAtMs({
    sentAtMs: latestUser ? sentRequests.get(latestUser.id)?.sentAtMs : null,
    userCreatedAt: latestUser?.createdAt,
    fallbackStartedAtMs: latestRunning ? Date.parse(latestRunning.createdAt) : null,
  });
}

export function isAgentPromptExecutionDisabled(input: {
  isComposerDisabled: boolean;
  conversationExecutionDisabled: boolean;
  canEditTask: boolean;
  /** A Free member of a per-member team: the server refuses their agent turns. */
  planRequired: boolean;
}): boolean {
  return input.planRequired || input.isComposerDisabled || input.conversationExecutionDisabled || !input.canEditTask;
}

export function hasSettledLifecycleAfterLatestUser(envelopes: readonly AgentEventEnvelope[]): boolean {
  let latestUser: AgentEventEnvelope | null = null;
  let latestLifecycle: AgentEventEnvelope | null = null;
  for (const envelope of envelopes) {
    if (
      envelope.content.type === "message" &&
      envelope.content.role === "user" &&
      (!latestUser || envelope.seq > latestUser.seq)
    ) {
      latestUser = envelope;
    }
    if (envelope.content.type === "lifecycle" && (!latestLifecycle || envelope.seq > latestLifecycle.seq)) {
      latestLifecycle = envelope;
    }
  }

  if (!latestUser || !latestLifecycle || latestLifecycle.seq <= latestUser.seq) return false;
  return resolveAgentSessionDisplayState({
    fallbackStatus: null,
    sessionStatus: latestLifecycle.content.type === "lifecycle" ? latestLifecycle.content.status : null,
    initialStatus: null,
  }).isSettled;
}

/** What the composer timer says while a turn is queued behind another one. */
export const COMPOSER_QUEUED_LABEL = "Waiting in queue";
/** What it says once the agent is actually producing the answer. */
export const COMPOSER_RUNNING_LABEL = "Generating";

/**
 * The label for the composer timer.
 *
 * A turn that is `queued` has not started: within one project the server runs a
 * single turn at a time, so every other chat waits behind a project-wide lease.
 * Saying "Generating" through that wait is a false statement about the product's
 * state, and users read the ticking timer as a stuck generation and report it as
 * an outage. The badge and breadcrumb already resolve this lifecycle through
 * `resolveAgentSessionDisplayState`; this keeps the third indicator on the same
 * screen from contradicting them.
 *
 * Optimistic sends carry no lifecycle yet (`status` null). They are genuinely
 * about to run, and the server has not said otherwise, so they keep the running
 * label rather than claiming a queue position nothing has reported.
 */
export function resolveComposerRunningLabel(status: AgentSessionStatus | null | undefined): string {
  return status === "queued" ? COMPOSER_QUEUED_LABEL : COMPOSER_RUNNING_LABEL;
}

/**
 * The composer-adjacent status is the single visible timer for an active turn.
 * It starts optimistically on send and remains visible through queued and
 * running lifecycle states.
 */
export function shouldShowComposerRunningStatus({
  isTurnActive,
  runningStartedAtMs,
}: ComposerRunningStatusInput): boolean {
  return isTurnActive && runningStartedAtMs !== null;
}

export function shouldClearOptimisticTurnStatus(
  optimisticStartedAtMs: number | null,
  authoritativeStartedAtMs: number | null,
  { isAgentTurnBusy }: ComposerRunningDisplayState,
  hasSettledCurrentTurn: boolean,
): boolean {
  return (
    optimisticStartedAtMs !== null &&
    ((isAgentTurnBusy && authoritativeStartedAtMs !== null) ||
      (hasSettledCurrentTurn && authoritativeStartedAtMs === optimisticStartedAtMs))
  );
}

export function useComposerRunningStatus(
  authoritativeStartedAtMs: number | null,
  { isAgentTurnBusy, status }: ComposerRunningDisplayState,
  hasSettledCurrentTurn: boolean,
) {
  const [optimisticStartedAtMs, setOptimisticStartedAtMs] = useState<number | null>(null);
  useEffect(() => {
    if (
      shouldClearOptimisticTurnStatus(
        optimisticStartedAtMs,
        authoritativeStartedAtMs,
        {
          isAgentTurnBusy,
        },
        hasSettledCurrentTurn,
      )
    ) {
      setOptimisticStartedAtMs(null);
    }
  }, [authoritativeStartedAtMs, hasSettledCurrentTurn, isAgentTurnBusy, optimisticStartedAtMs]);
  const onSubmissionStateChange = useCallback<TurnSubmissionStateChange>((startedAtMs, active) => {
    setOptimisticStartedAtMs((current) => nextOptimisticTurnStartedAtMs(current, startedAtMs, active));
  }, []);
  const startedAtMs = optimisticStartedAtMs ?? authoritativeStartedAtMs;
  return {
    startedAtMs,
    label: resolveComposerRunningLabel(status),
    visible: shouldShowComposerRunningStatus({
      isTurnActive: optimisticStartedAtMs !== null || isAgentTurnBusy,
      runningStartedAtMs: startedAtMs,
    }),
    onSubmissionStateChange,
  };
}
