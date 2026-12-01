import { type Dispatch, type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type AgentEventEnvelope,
  type AgentSessionStatus,
  cancelSessionCompaction,
  compactSession,
  getTaskSession,
  type SessionSkill,
  scheduleSessionCompaction,
  type TaskSessionResponse,
} from "../api/agent-session";
import { ApiError } from "../api/client";
import type { TaskConversationItem } from "../api/task-conversation";
import {
  awaitingBoundaryForCommittedCompaction,
  CONTEXT_COMPACTION_MIN_MESSAGE_ENTRIES,
  type ContextCompactionAction,
  type ContextCompactionAwaitingBoundary,
  type ContextCompactionEditPermission,
  type ContextCompactionRequestResult,
  compactRequestAfterConfirmedCancel,
  countCompactionEligibleMessages,
  deferredCompactionTerminalRequestIds,
  deriveContextCompactionState,
  describeContextCompactionFailure,
  hasObservedContextCompactionBoundary,
  isContextCompactionFailureRetryable,
  latestDeferredCompactionTerminalSeq,
  resolveDeferredCompactionTimeline,
  shouldApplyCompactionHydration,
} from "../lib/context-compaction-state";
import { resolveLoadedSessionSkills } from "../lib/context-window-stats";
import { compactionEligibleMessageCount, newestEligibleMessageSeq } from "../lib/session-durable-facts";
import { STORAGE_KEYS } from "../lib/storage-keys";
import { reportTaskConversationAccessLoss } from "../lib/task-conversation-access-loss";
import { useChatSessionStoreApi } from "../stores/chat-session-store";

const EMPTY_SESSION_SKILLS: readonly SessionSkill[] = [];
const EMPTY_SESSION_ENVELOPES: readonly AgentEventEnvelope[] = [];
const EMPTY_SESSION_VERSIONS: TaskSessionResponse["versions"] = [];
const EMPTY_REQUEST_IDS: readonly string[] = [];
const MAX_PERSISTED_MANUAL_COMPACTION_COOLDOWN_MS = 60_000;

function getSessionStorage(): Storage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function readStoredCooldownDeadline(): number | null {
  const storage = getSessionStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(STORAGE_KEYS.manualCompactionCooldownDeadline);
    if (raw === null) return null;
    const deadline = Number(raw);
    const now = Date.now();
    if (
      !Number.isSafeInteger(deadline) ||
      deadline <= now ||
      deadline > now + MAX_PERSISTED_MANUAL_COMPACTION_COOLDOWN_MS
    ) {
      storage.removeItem(STORAGE_KEYS.manualCompactionCooldownDeadline);
      return null;
    }
    return deadline;
  } catch {
    return null;
  }
}

function writeStoredCooldownDeadline(deadline: number): void {
  try {
    globalThis.sessionStorage?.setItem(STORAGE_KEYS.manualCompactionCooldownDeadline, String(deadline));
  } catch {
    // The active hook still owns the in-memory timer when browser storage is unavailable.
  }
}

function clearStoredCooldownDeadline(): void {
  try {
    globalThis.sessionStorage?.removeItem(STORAGE_KEYS.manualCompactionCooldownDeadline);
  } catch {
    // An unavailable storage surface must not break compaction state reconciliation.
  }
}

interface SessionDetailsSnapshot {
  sessionId: string;
  skills: readonly SessionSkill[];
  spendUsd: number | null;
  sandboxComputeSpendUsd: number | null;
  compactRequestedAt: string | null;
  versionCount: number;
  versions: TaskSessionResponse["versions"];
  contextWindow: TaskSessionResponse["contextWindow"];
  runCounts: TaskSessionResponse["runCounts"];
}

interface LocalCompactionRequest {
  sessionId: string;
  action: ContextCompactionAction;
  result: ContextCompactionRequestResult;
  /** Newest eligible message when the result arrived; a noop clears once a newer one lands. */
  newestMessageSeq: number;
}

interface DeferredTerminalDismissal {
  sessionId: string;
  requestIds: readonly string[];
}

interface LocalCompactionAction {
  sessionId: string;
  action: ContextCompactionAction;
}

export interface UseContextCompactionInput {
  taskId: string;
  sessionId: string | null;
  requestedSessionId: string | null;
  storeSessionId: string | null;
  envelopes: readonly AgentEventEnvelope[];
  items?: readonly TaskConversationItem[] | undefined;
  runSettledSeq: number;
  sessionStatus: AgentSessionStatus | null;
  editPermission: ContextCompactionEditPermission;
  projectArchived: boolean;
  handleSessionDetailsAccessLoss?: (error: unknown) => boolean;
}

export function useContextCompaction(input: UseContextCompactionInput) {
  const [localAction, setLocalAction] = useState<LocalCompactionAction | null>(null);
  const [request, setRequest] = useState<LocalCompactionRequest | null>(null);
  const [awaitingBoundary, setAwaitingBoundary] = useState<ContextCompactionAwaitingBoundary | null>(null);
  const [terminalDismissal, setTerminalDismissal] = useState<DeferredTerminalDismissal | null>(null);
  const eligibleMessageCount = useMemo(
    () =>
      input.items
        ? compactionEligibleMessageCount(input.items, input.sessionId, input.envelopes)
        : countCompactionEligibleMessages(input.envelopes),
    [input.envelopes, input.items, input.sessionId],
  );
  const newestMessageSeq = useMemo(
    () => newestEligibleMessageSeq(input.items ?? [], input.sessionId, input.envelopes),
    [input.envelopes, input.items, input.sessionId],
  );
  const newestMessageSeqRef = useRef(newestMessageSeq);
  const activeSessionRef = useRef(input.sessionId);
  const cooldownTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cooldownGenerationRef = useRef(0);
  newestMessageSeqRef.current = newestMessageSeq;
  activeSessionRef.current = input.sessionId;
  const stopCooldownTimer = useCallback(() => {
    cooldownGenerationRef.current += 1;
    if (cooldownTimerRef.current !== null) {
      clearTimeout(cooldownTimerRef.current);
      cooldownTimerRef.current = null;
    }
  }, []);
  const clearCooldown = useCallback(
    (sessionId?: string | null) => {
      stopCooldownTimer();
      clearStoredCooldownDeadline();
      if (sessionId) {
        setRequest((current) =>
          current?.sessionId === sessionId && current.result.kind === "cooldown" ? null : current,
        );
      }
    },
    [stopCooldownTimer],
  );
  const activateCooldown = useCallback(
    (sessionId: string, deadline: number) => {
      stopCooldownTimer();
      const generation = cooldownGenerationRef.current;
      const tick = () => {
        if (cooldownGenerationRef.current !== generation || activeSessionRef.current !== sessionId) return;
        const remaining = Math.ceil((deadline - Date.now()) / 1_000);
        if (remaining <= 0) {
          cooldownTimerRef.current = null;
          clearStoredCooldownDeadline();
          setRequest((current) =>
            current?.sessionId === sessionId && current.result.kind === "cooldown"
              ? {
                  ...current,
                  result: { kind: "cooldown_expired" },
                }
              : current,
          );
          return;
        }
        setRequest((current) =>
          current?.sessionId === sessionId && current.result.kind === "cooldown"
            ? {
                ...current,
                result: {
                  kind: "cooldown",
                  retryAfterSeconds: remaining,
                  announcedRetryAfterSeconds:
                    current.result.announcedRetryAfterSeconds ?? current.result.retryAfterSeconds,
                },
              }
            : {
                sessionId,
                action: "immediate",
                result: {
                  kind: "cooldown",
                  retryAfterSeconds: remaining,
                  announcedRetryAfterSeconds: remaining,
                },
                newestMessageSeq: newestMessageSeqRef.current,
              },
        );
        cooldownTimerRef.current = setTimeout(tick, 1_000);
      };
      cooldownTimerRef.current = setTimeout(tick, 1_000);
    },
    [stopCooldownTimer],
  );
  const startCooldown = useCallback(
    (sessionId: string, retryAfterSeconds: number) => {
      const candidateDeadline = Date.now() + retryAfterSeconds * 1_000;
      const deadline = Math.max(readStoredCooldownDeadline() ?? 0, candidateDeadline);
      writeStoredCooldownDeadline(deadline);
      activateCooldown(sessionId, deadline);
    },
    [activateCooldown],
  );

  useEffect(() => () => stopCooldownTimer(), [stopCooldownTimer]);
  const {
    sessionDetails,
    setSessionDetails,
    hydrationGenerationRef,
    latestTerminalSeqRef,
    terminalRequestIdsRef,
    loadedSkills,
    sessionSpendUsd,
    sessionSandboxComputeSpendUsd,
    versionCount,
    versions,
    contextWindow,
    runCounts,
  } = useCompactionSessionDetails(input);

  useEffect(() => {
    if (!input.sessionId || input.sessionStatus !== "idle") {
      stopCooldownTimer();
      return;
    }
    const deadline = readStoredCooldownDeadline();
    if (deadline === null) {
      setRequest((current) =>
        current?.sessionId === input.sessionId && current.result.kind === "cooldown" ? null : current,
      );
      return;
    }
    const remaining = Math.ceil((deadline - Date.now()) / 1_000);
    setRequest({
      sessionId: input.sessionId,
      action: "immediate",
      result: {
        kind: "cooldown",
        retryAfterSeconds: remaining,
        announcedRetryAfterSeconds: remaining,
      },
      newestMessageSeq: newestMessageSeqRef.current,
    });
    activateCooldown(input.sessionId, deadline);
    return stopCooldownTimer;
  }, [activateCooldown, input.sessionId, input.sessionStatus, stopCooldownTimer]);

  useEffect(() => {
    setRequest((current) => {
      if (!current || current.sessionId !== input.sessionId || current.result.kind !== "noop") return current;
      return newestMessageSeq > current.newestMessageSeq ? null : current;
    });
  }, [newestMessageSeq, input.sessionId]);

  useEffect(() => {
    setAwaitingBoundary((current) => {
      if (!current || current.sessionId !== input.sessionId) return current;
      return hasObservedContextCompactionBoundary(input.envelopes, current) ? null : current;
    });
  }, [input.envelopes, input.sessionId]);

  const activeRequest = request?.sessionId === input.sessionId ? request : null;
  const activeAwaitingBoundary = awaitingBoundary?.sessionId === input.sessionId ? awaitingBoundary : null;
  const hydratedRequestId = sessionDetails?.sessionId === input.sessionId ? sessionDetails.compactRequestedAt : null;
  const dismissedRequestIds =
    terminalDismissal?.sessionId === input.sessionId ? terminalDismissal.requestIds : EMPTY_REQUEST_IDS;
  const timeline = useMemo(
    () => resolveDeferredCompactionTimeline(input.envelopes, hydratedRequestId, dismissedRequestIds),
    [dismissedRequestIds, hydratedRequestId, input.envelopes],
  );
  const effectiveActiveRequest =
    activeRequest?.result.kind === "scheduled" && timeline.pendingRequestId === null
      ? null
      : (activeRequest?.result ?? null);
  const effectiveRequest =
    activeRequest?.action === "immediate" ? effectiveActiveRequest : (timeline.requestResult ?? effectiveActiveRequest);
  const activeLocalAction = localAction?.sessionId === input.sessionId ? localAction.action : null;
  const localCompacting = activeLocalAction === "immediate";
  const compactionState = useMemo(
    () =>
      deriveContextCompactionState({
        editPermission: input.editPermission,
        projectArchived: input.projectArchived,
        sessionStatus: input.sessionStatus,
        deferredPending: timeline.pendingRequestId !== null,
        awaitingBoundary: activeAwaitingBoundary !== null,
        awaitingBoundaryPublishFailed: activeAwaitingBoundary?.publishFailed ?? false,
        localCompacting,
        localActionPending: activeLocalAction,
        requestResult: effectiveRequest,
        eligible: eligibleMessageCount >= CONTEXT_COMPACTION_MIN_MESSAGE_ENTRIES,
      }),
    [
      activeAwaitingBoundary,
      localCompacting,
      effectiveRequest,
      eligibleMessageCount,
      input.editPermission,
      input.projectArchived,
      input.sessionStatus,
      activeLocalAction,
      timeline.pendingRequestId,
    ],
  );
  const compacting = compactionState.kind === "compacting";

  const { compactNow, schedule, cancel } = useContextCompactionActions({
    taskId: input.taskId,
    sessionId: input.sessionId,
    pendingRequestId: timeline.pendingRequestId,
    newestMessageSeq,
    activeSessionRef,
    hydrationGenerationRef,
    latestTerminalSeqRef,
    terminalRequestIdsRef,
    ...(input.handleSessionDetailsAccessLoss
      ? { handleSessionDetailsAccessLoss: input.handleSessionDetailsAccessLoss }
      : {}),
    setAwaitingBoundary,
    clearCooldown,
    setLocalAction,
    setRequest,
    setSessionDetails,
    setTerminalDismissal,
    startCooldown,
  });

  const runCompactionAction = useCallback(() => {
    if (compactionState.action === "schedule") {
      void schedule();
    } else if (compactionState.action === "cancel") {
      void cancel();
    } else if (compactionState.action === "immediate") {
      void compactNow();
    }
  }, [cancel, compactNow, compactionState.action, schedule]);

  return {
    loadedSkills,
    sessionSpendUsd,
    sessionSandboxComputeSpendUsd,
    versionCount,
    versions,
    contextWindow,
    runCounts,
    compacting,
    compactionState,
    runCompactionAction,
  };
}

function useCompactionSessionDetails(input: UseContextCompactionInput) {
  const [sessionDetails, setSessionDetails] = useState<SessionDetailsSnapshot | null>(null);
  const hydrationGenerationRef = useRef(0);
  const latestTerminalSeq = useMemo(() => latestDeferredCompactionTerminalSeq(input.envelopes), [input.envelopes]);
  const latestTerminalSeqRef = useRef(latestTerminalSeq);
  latestTerminalSeqRef.current = latestTerminalSeq;
  const terminalRequestIds = useMemo(() => deferredCompactionTerminalRequestIds(input.envelopes), [input.envelopes]);
  const terminalRequestIdsRef = useRef(terminalRequestIds);
  terminalRequestIdsRef.current = terminalRequestIds;
  const persistedSessionSkills =
    sessionDetails?.sessionId === input.requestedSessionId ? sessionDetails.skills : EMPTY_SESSION_SKILLS;
  const sessionSpendUsd = sessionDetails?.sessionId === input.requestedSessionId ? sessionDetails.spendUsd : null;
  const sessionSandboxComputeSpendUsd =
    sessionDetails?.sessionId === input.requestedSessionId ? sessionDetails.sandboxComputeSpendUsd : null;
  const versionCount = sessionDetails?.sessionId === input.requestedSessionId ? sessionDetails.versionCount : 0;
  const versions =
    sessionDetails?.sessionId === input.requestedSessionId ? sessionDetails.versions : EMPTY_SESSION_VERSIONS;
  const contextWindow = sessionDetails?.sessionId === input.requestedSessionId ? sessionDetails.contextWindow : null;
  const runCounts = sessionDetails?.sessionId === input.requestedSessionId ? sessionDetails.runCounts : null;
  const sessionEnvelopes =
    input.storeSessionId === input.requestedSessionId ? input.envelopes : EMPTY_SESSION_ENVELOPES;
  const loadedSkills = useMemo(
    () => resolveLoadedSessionSkills(sessionEnvelopes, persistedSessionSkills),
    [persistedSessionSkills, sessionEnvelopes],
  );

  useEffect(() => {
    void input.runSettledSeq;
    if (!input.requestedSessionId) return;
    let cancelled = false;
    const requestedSessionId = input.requestedSessionId;
    const generation = ++hydrationGenerationRef.current;
    const terminalSeqAtStart = latestTerminalSeq;
    void getTaskSession(input.taskId, requestedSessionId)
      .then((result) => {
        if (
          cancelled ||
          !shouldApplyCompactionHydration({
            expectedGeneration: generation,
            currentGeneration: hydrationGenerationRef.current,
            terminalSeqAtStart,
            terminalSeqNow: latestTerminalSeqRef.current,
            requestedSessionId,
            responseSessionId: result.sessionId,
          })
        ) {
          return;
        }
        setSessionDetails({
          sessionId: requestedSessionId,
          skills: result.sessionSkills,
          spendUsd: result.sessionSpendUsd,
          sandboxComputeSpendUsd: result.sessionSandboxComputeSpendUsd,
          compactRequestedAt: result.compactRequestedAt,
          versionCount: result.versionCount,
          versions: result.versions,
          contextWindow: result.contextWindow,
          runCounts: result.runCounts,
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (reportTaskConversationAccessLoss(error, input.handleSessionDetailsAccessLoss)) {
          setSessionDetails(null);
          return;
        }
        console.warn("[useContextCompaction] failed to refresh session details", error);
      });
    return () => {
      cancelled = true;
    };
  }, [
    input.handleSessionDetailsAccessLoss,
    input.requestedSessionId,
    input.runSettledSeq,
    input.taskId,
    latestTerminalSeq,
  ]);

  return {
    sessionDetails,
    setSessionDetails,
    hydrationGenerationRef,
    latestTerminalSeqRef,
    terminalRequestIdsRef,
    loadedSkills,
    sessionSpendUsd,
    sessionSandboxComputeSpendUsd,
    versionCount,
    versions,
    contextWindow,
    runCounts,
  };
}

interface ContextCompactionActionsInput {
  taskId: string;
  sessionId: string | null;
  pendingRequestId: string | null;
  newestMessageSeq: number;
  activeSessionRef: { current: string | null };
  hydrationGenerationRef: { current: number };
  latestTerminalSeqRef: { current: number | null };
  terminalRequestIdsRef: { current: readonly string[] };
  handleSessionDetailsAccessLoss?: (error: unknown) => boolean;
  setAwaitingBoundary: Dispatch<SetStateAction<ContextCompactionAwaitingBoundary | null>>;
  clearCooldown: () => void;
  setLocalAction: Dispatch<SetStateAction<LocalCompactionAction | null>>;
  setRequest: Dispatch<SetStateAction<LocalCompactionRequest | null>>;
  setSessionDetails: Dispatch<SetStateAction<SessionDetailsSnapshot | null>>;
  setTerminalDismissal: Dispatch<SetStateAction<DeferredTerminalDismissal | null>>;
  startCooldown: (sessionId: string, retryAfterSeconds: number) => void;
}

function useContextCompactionActions(input: ContextCompactionActionsInput) {
  const chatSessionStore = useChatSessionStoreApi();
  const compactNow = useCallback(async () => {
    if (!input.sessionId) return;
    const actionSessionId = input.sessionId;
    input.clearCooldown();
    input.setRequest(null);
    input.setAwaitingBoundary(null);
    input.setLocalAction({ sessionId: actionSessionId, action: "immediate" });
    try {
      const outcome = await compactSession(actionSessionId);
      if (input.activeSessionRef.current !== actionSessionId) return;
      if (outcome.kind !== "response") {
        input.setRequest({
          sessionId: actionSessionId,
          action: "immediate",
          result: outcome,
          newestMessageSeq: input.newestMessageSeq,
        });
        if (outcome.kind === "cooldown") input.startCooldown(actionSessionId, outcome.retryAfterSeconds);
        return;
      }
      const result = outcome.response;
      if (result.compacted) {
        if (result.throughSeq === null) {
          input.setRequest({
            sessionId: actionSessionId,
            action: "immediate",
            result: {
              kind: "failure",
              reason: "Context was compacted, but its receipt could not be matched. Reload this chat to reconcile.",
              retryable: false,
            },
            newestMessageSeq: input.newestMessageSeq,
          });
        } else {
          input.setAwaitingBoundary(
            awaitingBoundaryForCommittedCompaction(actionSessionId, result, chatSessionStore.getState().envelopes),
          );
        }
      } else {
        const requestResult: ContextCompactionRequestResult =
          result.reason === "not_enough_messages" || result.reason === "summary_unavailable"
            ? { kind: "noop", reason: result.reason }
            : result.reason === "input_exceeds_summary_limit"
              ? { kind: "oversize" }
              : {
                  kind: "failure",
                  reason: result.reason
                    ? `Context was not compacted: ${result.reason}.`
                    : "Context was not compacted. Try again.",
                  retryable: false,
                };
        input.setRequest({
          sessionId: actionSessionId,
          action: "immediate",
          result: requestResult,
          newestMessageSeq: input.newestMessageSeq,
        });
      }
    } catch (error) {
      if (input.activeSessionRef.current !== actionSessionId) return;
      if (handleContextCompactionAccessLoss(input, error)) return;
      input.setRequest({
        sessionId: actionSessionId,
        action: "immediate",
        result: requestFailure(error),
        newestMessageSeq: input.newestMessageSeq,
      });
    } finally {
      input.setLocalAction((current) =>
        current?.sessionId === actionSessionId && current.action === "immediate" ? null : current,
      );
    }
  }, [chatSessionStore, input]);

  const schedule = useCallback(async () => {
    if (!input.sessionId) return;
    const actionSessionId = input.sessionId;
    input.setRequest(null);
    input.setAwaitingBoundary(null);
    input.setLocalAction({ sessionId: actionSessionId, action: "schedule" });
    try {
      const result = await scheduleSessionCompaction(actionSessionId);
      if (input.activeSessionRef.current !== actionSessionId) return;
      if (!result.scheduled) {
        input.setRequest({
          sessionId: actionSessionId,
          action: "schedule",
          result:
            result.reason === "input_exceeds_summary_limit"
              ? { kind: "oversize" }
              : { kind: "noop", reason: result.reason },
          newestMessageSeq: input.newestMessageSeq,
        });
        return;
      }
      input.hydrationGenerationRef.current += 1;
      input.setSessionDetails((current) =>
        current?.sessionId === actionSessionId
          ? { ...current, compactRequestedAt: result.requestId }
          : {
              sessionId: actionSessionId,
              skills: EMPTY_SESSION_SKILLS,
              spendUsd: null,
              sandboxComputeSpendUsd: null,
              compactRequestedAt: result.requestId,
              versionCount: 0,
              versions: EMPTY_SESSION_VERSIONS,
              contextWindow: null,
              runCounts: null,
            },
      );
      input.setRequest({
        sessionId: actionSessionId,
        action: "schedule",
        result: { kind: "scheduled", reason: "Compaction scheduled." },
        newestMessageSeq: input.newestMessageSeq,
      });
    } catch (error) {
      if (input.activeSessionRef.current !== actionSessionId) return;
      if (handleContextCompactionAccessLoss(input, error)) return;
      input.setRequest({
        sessionId: actionSessionId,
        action: "schedule",
        result: requestFailure(error),
        newestMessageSeq: input.newestMessageSeq,
      });
    } finally {
      input.setLocalAction((current) =>
        current?.sessionId === actionSessionId && current.action === "schedule" ? null : current,
      );
    }
  }, [input]);

  const cancel = useCallback(async () => {
    const requestId = input.pendingRequestId;
    if (!input.sessionId || !requestId) return;
    const actionSessionId = input.sessionId;
    const terminalRequestIdsAtStart = [...input.terminalRequestIdsRef.current, requestId];
    input.setLocalAction({ sessionId: actionSessionId, action: "cancel" });
    let didCancel = false;
    try {
      const result = await cancelSessionCompaction(actionSessionId, requestId);
      if (input.activeSessionRef.current !== actionSessionId) return;
      didCancel = result.cancelled;
      if (didCancel) {
        input.setTerminalDismissal({
          sessionId: actionSessionId,
          requestIds: [...new Set(terminalRequestIdsAtStart)],
        });
        input.hydrationGenerationRef.current += 1;
        input.setSessionDetails((current) =>
          current?.sessionId === actionSessionId
            ? {
                ...current,
                compactRequestedAt: compactRequestAfterConfirmedCancel(current.compactRequestedAt, requestId),
              }
            : current,
        );
        input.setRequest({
          sessionId: actionSessionId,
          action: "cancel",
          result: { kind: "cancelled", reason: "Scheduled compaction cancelled." },
          newestMessageSeq: input.newestMessageSeq,
        });
      }
    } catch (error) {
      if (input.activeSessionRef.current !== actionSessionId) return;
      if (handleContextCompactionAccessLoss(input, error)) return;
      input.setRequest({
        sessionId: actionSessionId,
        action: "cancel",
        result: {
          kind: "failure",
          reason:
            error instanceof Error && error.message
              ? error.message
              : "Scheduled compaction could not be cancelled. The request remains scheduled.",
          retryable: true,
        },
        newestMessageSeq: input.newestMessageSeq,
      });
      return;
    } finally {
      input.setLocalAction((current) =>
        current?.sessionId === actionSessionId && current.action === "cancel" ? null : current,
      );
    }
    try {
      if (input.activeSessionRef.current !== actionSessionId) return;
      const generation = ++input.hydrationGenerationRef.current;
      const terminalSeqAtStart = input.latestTerminalSeqRef.current;
      const hydrated = await getTaskSession(input.taskId, actionSessionId);
      if (input.activeSessionRef.current !== actionSessionId) return;
      if (
        !shouldApplyCompactionHydration({
          expectedGeneration: generation,
          currentGeneration: input.hydrationGenerationRef.current,
          terminalSeqAtStart,
          terminalSeqNow: input.latestTerminalSeqRef.current,
          requestedSessionId: actionSessionId,
          responseSessionId: hydrated.sessionId,
        })
      ) {
        return;
      }
      input.setSessionDetails({
        sessionId: actionSessionId,
        skills: hydrated.sessionSkills,
        spendUsd: hydrated.sessionSpendUsd,
        sandboxComputeSpendUsd: hydrated.sessionSandboxComputeSpendUsd,
        compactRequestedAt: hydrated.compactRequestedAt,
        versionCount: hydrated.versionCount,
        versions: hydrated.versions,
        contextWindow: hydrated.contextWindow,
        runCounts: hydrated.runCounts,
      });
      if (didCancel && hydrated.compactRequestedAt === null) input.setRequest(null);
    } catch (error) {
      if (reportTaskConversationAccessLoss(error, input.handleSessionDetailsAccessLoss)) {
        input.setSessionDetails(null);
        return;
      }
      console.warn("[useContextCompaction] failed to reconcile deferred compaction after cancel", error);
    }
  }, [input]);

  return { cancel, compactNow, schedule };
}

function handleContextCompactionAccessLoss(input: ContextCompactionActionsInput, error: unknown): boolean {
  if (!reportTaskConversationAccessLoss(error, input.handleSessionDetailsAccessLoss)) return false;
  input.setSessionDetails(null);
  return true;
}

function requestFailure(error: unknown): ContextCompactionRequestResult {
  const body = error instanceof ApiError && error.body && typeof error.body === "object" ? error.body : null;
  const code = body && "code" in body && typeof body.code === "string" ? body.code : null;
  const fallback = error instanceof Error ? error.message : "";
  const rejectedCooldown = error instanceof ApiError && error.status === 429 && code === "RATE_LIMITED";
  return {
    kind: "failure",
    reason: describeContextCompactionFailure(code, fallback),
    retryable: !rejectedCooldown && isContextCompactionFailureRetryable(code),
  };
}
