// biome-ignore-all lint/style/noRestrictedImports: bun test does not resolve @/ in page-level unit tests.
import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentSessionStatus } from "../api/agent-session";
import { getTaskSession } from "../api/agent-session";
import { useAgentSession } from "../providers/AgentSessionProvider";
import {
  isTaskConversationAccessLoss,
  type TaskConversationAccess,
  useTaskConversationStore,
} from "../stores/task-conversation-store";

const TERMINAL_STATUSES: ReadonlySet<AgentSessionStatus> = new Set(["idle", "error", "interrupted", "archived"]);

const SSE_STALE_MS = 10_000;
const POLL_INTERVAL_MS = 6_000;

export function isBusyStatus(status: AgentSessionStatus | null): boolean {
  return status === "queued" || status === "running" || status === "compacting";
}

export function isTerminalStatus(status: AgentSessionStatus | null): status is AgentSessionStatus {
  return status !== null && TERMINAL_STATUSES.has(status);
}

/**
 * Decide whether a polled DB status should override the SSE-derived spinner.
 * Only a terminal DB status counts, and only when SSE has gone quiet — a live
 * turn keeps SSE fresh and a lagging poll must never clear its spinner. A turn
 * that already took a Stop counts as paused while the worker saves its files:
 * the session reads `queued`/`running` until then. A reload reaches this on its
 * first poll, because no live event has arrived yet to make the stream fresh.
 */
export function decideFallbackStatus(input: {
  dbStatus: AgentSessionStatus | null;
  stopRequested: boolean;
  lastLiveActivityAt: number;
  now: number;
  requireStale: boolean;
}): AgentSessionStatus | null {
  if (input.requireStale && input.now - input.lastLiveActivityAt <= SSE_STALE_MS) return null;
  if (input.stopRequested && (input.dbStatus === "queued" || input.dbStatus === "running")) return "interrupted";
  return isTerminalStatus(input.dbStatus) ? input.dbStatus : null;
}

export interface StuckSessionFallback {
  fallbackStatus: AgentSessionStatus | null;
  refresh: () => void;
}

interface ScopedFallbackStatus {
  taskId: string;
  sessionId: string;
  liveStatusRevision: number;
  status: AgentSessionStatus;
}

export function resolveScopedFallbackStatus(
  stored: ScopedFallbackStatus | null,
  current: { taskId: string; sessionId: string | null; liveStatusRevision: number },
): AgentSessionStatus | null {
  return stored?.taskId === current.taskId &&
    stored.sessionId === current.sessionId &&
    stored.liveStatusRevision === current.liveStatusRevision
    ? stored.status
    : null;
}

export function shouldPollStuckSession(input: {
  isReplayComplete: boolean;
  sessionStatus: AgentSessionStatus | null;
  fallbackStatus: AgentSessionStatus | null;
}): boolean {
  return input.isReplayComplete && isBusyStatus(input.sessionStatus) && input.fallbackStatus === null;
}

export function isCurrentStuckSessionReconciliation(input: {
  expectedTaskId: string;
  expectedSessionId: string;
  expectedStateGeneration: number | undefined;
  expectedLiveStatusRevision: number;
  responseSessionId: string | null;
  currentTaskId: string;
  currentSessionId: string | null;
  currentStateGeneration: number | undefined;
  currentLiveStatusRevision: number;
}): boolean {
  return (
    input.currentTaskId === input.expectedTaskId &&
    input.currentSessionId === input.expectedSessionId &&
    input.responseSessionId === input.expectedSessionId &&
    input.currentStateGeneration === input.expectedStateGeneration &&
    input.currentLiveStatusRevision === input.expectedLiveStatusRevision
  );
}

export function useStuckSessionFallback(
  taskId: string,
  conversationAccess: TaskConversationAccess | null,
): StuckSessionFallback {
  const { sessionId, sessionStatus, liveStatusRevision, isReplayComplete, getLastLiveActivityAt } = useAgentSession();
  const [scopedFallbackStatus, setScopedFallbackStatus] = useState<ScopedFallbackStatus | null>(null);
  const fallbackStatus = resolveScopedFallbackStatus(scopedFallbackStatus, {
    taskId,
    sessionId,
    liveStatusRevision,
  });
  const denyTaskAccess = useTaskConversationStore((state) => state.denyTaskAccess);
  const currentScopeRef = useRef({ taskId, sessionId, liveStatusRevision });
  currentScopeRef.current = { taskId, sessionId, liveStatusRevision };

  useEffect(() => {
    if (!isBusyStatus(sessionStatus)) setScopedFallbackStatus(null);
  }, [sessionStatus]);

  const reconcile = useCallback(
    async (options: { requireStale: boolean }) => {
      if (!sessionId) return;
      if (options.requireStale && Date.now() - getLastLiveActivityAt() <= SSE_STALE_MS) {
        setScopedFallbackStatus(null);
        return;
      }
      const expectedTaskId = taskId;
      const expectedSessionId = sessionId;
      const expectedLiveStatusRevision = liveStatusRevision;
      const expectedStateGeneration = useTaskConversationStore.getState().tasks[taskId]?.stateGeneration;
      try {
        const result = await getTaskSession(expectedTaskId, expectedSessionId);
        const currentScope = currentScopeRef.current;
        const currentStateGeneration = useTaskConversationStore.getState().tasks[currentScope.taskId]?.stateGeneration;
        if (
          !isCurrentStuckSessionReconciliation({
            expectedTaskId,
            expectedSessionId,
            expectedStateGeneration,
            expectedLiveStatusRevision,
            responseSessionId: result.sessionId,
            currentTaskId: currentScope.taskId,
            currentSessionId: currentScope.sessionId,
            currentStateGeneration,
            currentLiveStatusRevision: currentScope.liveStatusRevision,
          })
        ) {
          return;
        }
        const status = decideFallbackStatus({
          dbStatus: result.status,
          stopRequested: result.stopRequested,
          lastLiveActivityAt: getLastLiveActivityAt(),
          now: Date.now(),
          requireStale: options.requireStale,
        });
        setScopedFallbackStatus(
          status === null
            ? null
            : {
                taskId: expectedTaskId,
                sessionId: expectedSessionId,
                liveStatusRevision: expectedLiveStatusRevision,
                status,
              },
        );
      } catch (error) {
        const currentScope = currentScopeRef.current;
        const currentStateGeneration = useTaskConversationStore.getState().tasks[currentScope.taskId]?.stateGeneration;
        if (
          conversationAccess &&
          expectedStateGeneration !== undefined &&
          isTaskConversationAccessLoss(error) &&
          isCurrentStuckSessionReconciliation({
            expectedTaskId,
            expectedSessionId,
            expectedStateGeneration,
            expectedLiveStatusRevision,
            responseSessionId: expectedSessionId,
            currentTaskId: currentScope.taskId,
            currentSessionId: currentScope.sessionId,
            currentStateGeneration,
            currentLiveStatusRevision: currentScope.liveStatusRevision,
          })
        ) {
          denyTaskAccess(expectedTaskId, conversationAccess, expectedStateGeneration);
        }
        // transient poll failure — keep the current view, retry next tick
      }
    },
    [conversationAccess, denyTaskAccess, taskId, sessionId, liveStatusRevision, getLastLiveActivityAt],
  );

  useEffect(() => {
    if (!shouldPollStuckSession({ isReplayComplete, sessionStatus, fallbackStatus })) return;
    let cancelled = false;
    // A hidden app polls nothing; it catches up the moment it is shown again.
    const tick = () => {
      if (cancelled || document.hidden) return;
      void reconcile({ requireStale: true });
    };
    tick();
    const id = window.setInterval(tick, POLL_INTERVAL_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [fallbackStatus, isReplayComplete, sessionStatus, reconcile]);

  const refresh = useCallback(() => {
    void reconcile({ requireStale: false });
  }, [reconcile]);

  return { fallbackStatus, refresh };
}
