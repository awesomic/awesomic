/**
 * AgentV2Page's session display-state owner, extracted per the >2000 LOC
 * hot-page rule.
 *
 * One hook resolves the visible session status and everything gated by it, so
 * the badge, chime, context stats, and composer cannot disagree about whether
 * the agent is still working. The terminal-stream projection in particular
 * (`resumeFailure` -> `streamTerminated`) lives here and nowhere else: an
 * expired sign-in or a removed chat means no further lifecycle envelope can
 * arrive, so the last busy status is stale by construction and every consumer
 * has to learn that from the same place.
 */

// Relative imports (not @/) so `bun test` resolves this hook's static
// dependency chain.
import { useCallback, useEffect, useMemo, useRef } from "react";
import type { AgentSessionStatus } from "../api/agent-session";
import {
  type AgentSessionDisplayState,
  deriveQuestionResumeState,
  resolveAgentSessionDisplayState,
} from "../lib/agent-session-display-state";
import { refreshTrialStatus } from "../lib/billing/trial-meter";
import { useAgentSession } from "../providers/AgentSessionProvider";
import { selectEnvelopes, useChatSessionStore } from "../stores/chat-session-store";
import { useCompletionSound } from "./use-completion-sound";

export interface AgentSessionDisplayStateInput {
  /** Terminal status polled from REST after the live stream went stale. */
  fallbackStatus: AgentSessionStatus | null;
  /** Authoritative REST status captured with session discovery, before replay. */
  initialStatus: AgentSessionStatus | null;
  /** Lets a session submitted from this tab chime before replay completes. */
  allowReplayCompletionSound: boolean;
}

export interface AgentSessionDisplayStateOwner {
  /** Visible state before any locally known compaction overlay. */
  base: AgentSessionDisplayState;
  /**
   * The same projection with the page's local compaction request applied. This
   * stays a projector instead of a second hook input because `localCompacting`
   * is itself derived from `base.status`, so it cannot be known at call time.
   */
  withLocalCompacting: (localCompacting: boolean) => AgentSessionDisplayState;
}

export function useAgentSessionDisplayState({
  fallbackStatus,
  initialStatus,
  allowReplayCompletionSound,
}: AgentSessionDisplayStateInput): AgentSessionDisplayStateOwner {
  const { sessionStatus, isReplayComplete, resumeFailure, following } = useAgentSession();
  const envelopes = useChatSessionStore(selectEnvelopes);
  const streamTerminated = resumeFailure !== null;
  const { hasPendingQuestion, answerSavedAwaitingResume } = useMemo(
    () => deriveQuestionResumeState(envelopes),
    [envelopes],
  );
  const base = resolveAgentSessionDisplayState({
    fallbackStatus,
    sessionStatus,
    initialStatus,
    streamTerminated,
    hasPendingQuestion,
    answerSavedAwaitingResume,
  });
  // Owned here so the chime can never be keyed off a different status source
  // than the badge — the exact disagreement the terminal-stream fix removed.
  // A view tab following its chat beside it shows the same status but leaves
  // the chime to the chat, so one finished turn sounds once.
  useCompletionSound(base.status, !following && (isReplayComplete || allowReplayCompletionSound));
  // A turn that ended moved the trial meter (or started the trial): read the status again.
  // Any end counts, a stopped or failed turn spent too.
  const prevStatusRef = useRef(base.status);
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = base.status;
    const busy = (status: AgentSessionStatus | null) => status === "queued" || status === "running";
    if (!following && busy(prev) && !busy(base.status) && base.status !== "compacting") refreshTrialStatus();
  }, [base.status, following]);
  const withLocalCompacting = useCallback(
    (localCompacting: boolean): AgentSessionDisplayState =>
      resolveAgentSessionDisplayState({
        fallbackStatus,
        sessionStatus,
        initialStatus,
        localCompacting,
        streamTerminated,
        hasPendingQuestion,
        answerSavedAwaitingResume,
      }),
    [answerSavedAwaitingResume, fallbackStatus, hasPendingQuestion, initialStatus, sessionStatus, streamTerminated],
  );
  return { base, withLocalCompacting };
}
