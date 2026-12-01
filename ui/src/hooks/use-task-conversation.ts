import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  type AgentEventEnvelope,
  type AgentModelId,
  type AgentProvider,
  type AgentSessionStatus,
  getTaskSession,
  type PendingAgentQuestion,
  type PromptAttachment,
  resetSessionToMessage,
} from "../api/agent-session";
import type { TaskConversationItem } from "../api/task-conversation";
import { buildSettlementNoticeMap } from "../components/chat/settlement-notice-context";
import type { AgentReasoningEffort } from "../lib/agent-models";

import { chatSearchItems } from "../lib/chat-search";
import { resolveInstantReadDeliveryOrigin } from "../lib/instant-read-boot";
import { findOpenQuestion, type OpenQuestion } from "../lib/open-question";
import {
  NO_RESUME_POINT,
  PENDING_RESUME_POINT,
  type ResumePoint,
  resumePointFor,
  withoutLiveOwnedRows,
} from "../lib/session-durable-facts";
import {
  runTaskConversationMutation,
  type TaskConversationAccessLossHandler,
} from "../lib/task-conversation-access-loss";
import { withoutReplayedToolGroups } from "../lib/tool-group-replay";
import { buildTurnWorkPreviews, type TurnWorkPreview } from "../lib/turn-work-preview";
import type { AgentEventDispatchCallbacks } from "../providers/agent-event-dispatch";
import { readChatStream, shouldResumeOnReturn, subscribeAppForeground } from "../providers/foreground-recovery";
import { resetWatermark } from "../providers/seq-watermark";
import { useAuthStore } from "../stores/auth-store";
import { useChatSessionStore } from "../stores/chat-session-store";
import {
  buildTaskConversationCheckpoints,
  conversationItemsWithoutActivePreviewReplay,
  isTaskConversationAccessLoss,
  type TaskConversationAccess,
  type TaskConversationTaskState,
  useTaskConversationContent,
  useTaskConversationStore,
} from "../stores/task-conversation-store";
import { useInstantReadSubmission } from "./use-instant-read-submission";

/** Stable empty list, so the projection never allocates for the common case. */
const EMPTY_CONVERSATION_ITEMS: readonly TaskConversationItem[] = [];
const NO_ENVELOPES: readonly AgentEventEnvelope[] = [];

export interface TaskConversationSentResult {
  sessionId: string;
  messageId: string;
  content: string;
  queued: boolean;
  attachments: PromptAttachment[];
  idempotencyKey?: string;
  sentAtMs?: number;
}

interface TaskConversationController {
  sessionId: string | null;
  sessionDiscoveryResolved: boolean;
  providerSessionId: string | null;
  /**
   * Where the chat stream resumes and up to which seq the loaded history draws
   * the chat. Until the first page settles, `providerSessionId` stays null so
   * the stream never opens from a seed computed over a page still loading, and
   * the point is `PENDING_RESUME_POINT` (history draws everything).
   */
  providerResume: ResumePoint;
  initialStatus: AgentSessionStatus | null;
  initialStatusEpoch: number;
  activeSessionProvider: AgentProvider | null;
  activeSessionModel: AgentModelId | null;
  /** Effort a chat another chat's agent created starts on; null for every other chat. */
  activeSessionRequestedEffort: AgentReasoningEffort | null;
  locallySubmittedSessionId: string | null;
  access: TaskConversationAccess | null;
  callbacks: AgentEventDispatchCallbacks;
  onSent: (result: TaskConversationSentResult) => void;
  /**
   * An interrupt returns the session's post-interrupt status. Reseeding it here
   * (with an epoch bump) makes `AgentSessionProvider` overwrite its own
   * `sessionStatus`, so the one resolved display state settles immediately
   * instead of waiting for the next lifecycle envelope.
   */
  onSessionReset: (status: AgentSessionStatus | null) => void;
  /**
   * Reset-to-message: reseeds the status like `onSessionReset` and recomputes
   * the resume point over the replaced history. The server reuses the dropped
   * seqs, so the old head would hide the next turn from the live view.
   */
  onMessageReset: (sessionId: string, status: AgentSessionStatus | null) => void;
}

interface AuthPrincipal {
  id: string;
  teamId: string | null;
}

interface TaskConversationScrollAuthority {
  explicitCheckpointSelectionRef: { current: string | null };
  followChatTailRef: { current: boolean };
  autoScrolledTaskRef: { current: string | null };
  scrollerRef: { current: { scrollTop: number } | null };
}

export interface TaskConversationLiveWindow {
  /** Seq up to which the loaded history draws the chat (`ResumePoint.liveFromSeq`). */
  liveFromSeq: number;
  /** The stream gave up (`resumeFailure`): history draws again what it hid for the live view. */
  streamFailed: boolean;
  /**
   * The stream is replaying the live turn and parks it until the replay
   * completes: the live view already owns that turn, so history withholds it
   * instead of drawing it once and handing it over a second later.
   */
  replayPending: boolean;
}

/** No seed: the stream replays everything, so every live row is newer than the history. */
const UNSEEDED_LIVE_WINDOW: TaskConversationLiveWindow = { liveFromSeq: 0, streamFailed: false, replayPending: false };

/**
 * `liveWindow.liveFromSeq` is the seq up to which the loaded history draws the
 * chat: only newer live rows may build a Work Preview, so cached envelopes
 * from an earlier visit and a settled chat's replay window stay out and the
 * history's tool groups stay rendered. The ids of those older live rows join
 * `durableConversationEnvelopeIds`, which tells the live chat view (desktop
 * and mobile alike) not to draw them a second time. With a Work Preview the
 * live view owns every newer row (`withoutLiveOwnedRows`), and so it does
 * while the stream's replay of that turn is still pending; unseeded, or once
 * the stream fails, history only yields rows whose live copy arrived. The open
 * question reads every live row: its pin is not a history row.
 */
export function projectTaskConversationPresentation(
  taskConversation: TaskConversationTaskState | null,
  allEnvelopes: readonly AgentEventEnvelope[],
  resolvedCurrentStatus: AgentSessionStatus | null,
  serverPendingQuestions: readonly PendingAgentQuestion[] = [],
  liveWindow: TaskConversationLiveWindow = UNSEEDED_LIVE_WINDOW,
): {
  workPreviews: TurnWorkPreview[];
  hasActiveWorkPreview: boolean;
  openQuestion: OpenQuestion | null;
  conversationItems: TaskConversationTaskState["items"];
  visibleTaskConversation: TaskConversationTaskState | null;
  durableConversationEnvelopeIds: ReadonlySet<string>;
  /** The loaded rows either view draws — the timeline or the live view — for the chat's search. */
  searchItems: readonly TaskConversationItem[];
  chatCheckpoints: ReturnType<typeof buildTaskConversationCheckpoints>;
  settlementNotices: ReturnType<typeof buildSettlementNoticeMap>;
} {
  const { liveFromSeq, streamFailed, replayPending } = liveWindow;
  const envelopes = liveFromSeq > 0 ? allEnvelopes.filter((envelope) => envelope.seq > liveFromSeq) : allEnvelopes;
  const workPreviews = buildTurnWorkPreviews(envelopes, { resolvedCurrentStatus });
  const hasActiveWorkPreview = workPreviews.length > 0;
  const activeSessionId = taskConversation?.activeSessionId ?? null;
  // The live chat pins the open question at its tail; history must not draw it a second time.
  const openQuestion = findOpenQuestion(
    taskConversation?.items ?? [],
    allEnvelopes,
    activeSessionId,
    serverPendingQuestions,
  );
  const withoutReplayedRows = conversationItemsWithoutActivePreviewReplay(
    taskConversation?.items ?? [],
    new Set(envelopes.map((envelope) => envelope.id)),
    hasActiveWorkPreview,
  );
  // The live view owns the turn (a Work Preview, or its replay still pending): history hides it by seq.
  // Otherwise, unseeded, or failed: history yields only tool groups whose live rows arrived, since
  // without a Work Preview the live view draws a turn's tool rows but leaves its messages to history.
  const liveOwnsTurn = hasActiveWorkPreview || replayPending;
  const replayItems =
    liveOwnsTurn && !streamFailed && liveFromSeq > 0
      ? withoutLiveOwnedRows(withoutReplayedRows, activeSessionId, liveFromSeq)
      : hasActiveWorkPreview || liveFromSeq > 0
        ? withoutReplayedToolGroups(withoutReplayedRows, envelopes)
        : withoutReplayedRows;
  const conversationItems =
    openQuestion === null
      ? replayItems
      : replayItems.filter(
          (item) =>
            item.id !== openQuestion.id &&
            !(item.type === "question" && item.questionId === openQuestion.question.questionId),
        );
  return {
    workPreviews,
    hasActiveWorkPreview,
    openQuestion,
    conversationItems,
    visibleTaskConversation:
      taskConversation && conversationItems !== taskConversation.items
        ? { ...taskConversation, items: conversationItems }
        : taskConversation,
    durableConversationEnvelopeIds: new Set([
      ...conversationItems.map((item) => item.id),
      ...allEnvelopes.filter((envelope) => envelope.seq <= liveFromSeq).map((envelope) => envelope.id),
    ]),
    searchItems: chatSearchItems({
      items: taskConversation?.items ?? EMPTY_CONVERSATION_ITEMS,
      timelineItems: conversationItems,
      // Without a Work Preview the live view draws only overlays; the turn's messages are the timeline's.
      liveEnvelopes: hasActiveWorkPreview ? envelopes : NO_ENVELOPES,
    }),
    chatCheckpoints: buildTaskConversationCheckpoints(conversationItems),
    // Built from the UNFILTERED durable items on purpose. `conversationItems`
    // has already dropped every message the active replay covers, which is
    // exactly the recovered reply a notice belongs to — reading it from there
    // would delete the notice at the moment it becomes relevant.
    settlementNotices: buildSettlementNoticeMap(taskConversation?.items ?? EMPTY_CONVERSATION_ITEMS),
  };
}

export function resetTaskConversationScrollAuthority(authority: TaskConversationScrollAuthority): void {
  authority.explicitCheckpointSelectionRef.current = null;
  authority.followChatTailRef.current = true;
  authority.autoScrolledTaskRef.current = null;
  if (authority.scrollerRef.current) authority.scrollerRef.current.scrollTop = 0;
}

interface TaskConversationScrollRestoreInput {
  taskId: string;
  scopeKey: string | null;
  /** The conversation is in the store. Its contents changing never re-triggers a restore. */
  ready: boolean;
  /** Comment and edit modes hide the chat; a hidden scroller would clamp the restore to 0. */
  hidden: boolean;
  scrollerRef: { current: HTMLDivElement | null };
  followChatTailRef: { current: boolean };
  autoScrolledTaskRef: { current: string | null };
  pauseFollowing: () => void;
}

/**
 * Puts the reader back where they left this chat, once per open: keyed by the
 * access scope alone, which `resetTaskConversationScrollAuthority` clears on
 * every navigation. Rows replaced, pages loaded and store generations after
 * that belong to tail-follow and the reading anchors, never to this restore.
 */
export function useTaskConversationScrollRestore({
  taskId,
  scopeKey,
  ready,
  hidden,
  scrollerRef,
  followChatTailRef,
  autoScrolledTaskRef,
  pauseFollowing,
}: TaskConversationScrollRestoreInput): void {
  useLayoutEffect(() => {
    if (!scopeKey || !ready || hidden) return;
    const scroller = scrollerRef.current;
    if (!scroller || scroller.offsetParent === null) return;
    if (autoScrolledTaskRef.current === scopeKey) return;

    // The rendered snapshot ignores scroll-only changes; the remembered position is the store's.
    const remembered = useTaskConversationStore.getState().tasks[taskId];
    const followsTail = remembered?.followsTail ?? true;
    followChatTailRef.current = followsTail;
    if (!followsTail) pauseFollowing();
    scroller.scrollTo({
      top: followsTail ? scroller.scrollHeight : (remembered?.scrollTop ?? 0),
      behavior: "auto",
    });
    autoScrolledTaskRef.current = scopeKey;
  }, [autoScrolledTaskRef, followChatTailRef, hidden, pauseFollowing, ready, scopeKey, scrollerRef, taskId]);
}

interface TaskConversationPageActionsInput {
  taskId: string;
  access: TaskConversationAccess | null;
  canEdit: boolean;
  sessionId: string | null;
  onAccessLoss: TaskConversationAccessLossHandler;
  /** Controller-owned reseed of the status and resume point the reset API just returned. */
  onMessageReset: (sessionId: string, status: AgentSessionStatus | null) => void;
}

interface TaskConversationPageActions {
  loadEarlierConversation: () => Promise<void>;
  resetConversationMessage: (sourceSessionId: string, messageId: string) => Promise<void>;
}

export function useTaskConversationPageActions({
  taskId,
  access,
  canEdit,
  sessionId,
  onAccessLoss,
  onMessageReset,
}: TaskConversationPageActionsInput): TaskConversationPageActions {
  const taskConversation = useTaskConversationContent(taskId);
  const loadEarlier = useTaskConversationStore((state) => state.loadEarlier);
  const replaceActiveEpoch = useTaskConversationStore((state) => state.replaceActiveEpoch);
  const replaceSessionEnvelopes = useChatSessionStore((state) => state.replaceSessionEnvelopes);
  // The windowed history keeps the reader's rows in place as the page lands above them.
  const loadEarlierConversation = useCallback(async () => {
    if (!access || !taskConversation || taskConversation.pageLoading) return;
    await loadEarlier(taskId, access);
  }, [access, loadEarlier, taskConversation, taskId]);

  const resetConversationMessage = useCallback(
    async (sourceSessionId: string, messageId: string) => {
      if (
        !canEdit ||
        !access ||
        !sessionId ||
        sourceSessionId !== sessionId ||
        taskConversation?.activeSessionId !== sessionId
      ) {
        throw new Error("Only messages in the current provider session can be reset.");
      }
      const result = await runTaskConversationMutation(() => resetSessionToMessage(sessionId, messageId), onAccessLoss);
      resetWatermark(`chat:${sessionId}`);
      replaceSessionEnvelopes(result.sessionId, result.envelopes);
      replaceActiveEpoch(taskId, access, result.sessionId, result.envelopes);
      onMessageReset(result.sessionId, result.status);
    },
    [
      access,
      canEdit,
      onAccessLoss,
      onMessageReset,
      replaceActiveEpoch,
      replaceSessionEnvelopes,
      sessionId,
      taskConversation?.activeSessionId,
      taskId,
    ],
  );

  return { loadEarlierConversation, resetConversationMessage };
}

export function taskConversationAccessForAuth(
  user: AuthPrincipal | null,
  generation: number,
): TaskConversationAccess | null {
  return user
    ? {
        principalKey: `${user.id}:${user.teamId ?? "no-team"}`,
        generation,
      }
    : null;
}

export function useTaskConversationController(
  taskId: string | undefined,
  _urlSessionId: string | null,
): TaskConversationController {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionDiscovery, setSessionDiscovery] = useState<{ scopeKey: string; resolved: boolean } | null>(null);
  const [locallySubmittedSessionId, setLocallySubmittedSessionId] = useInstantReadSubmission(sessionId);
  const [initialStatus, setInitialStatus] = useState<AgentSessionStatus | null>(null);
  const [initialStatusEpoch, setInitialStatusEpoch] = useState(0);
  // What the discovered session ran with, keyed by the discovery scope it was
  // read under. Kept across effect re-runs: a kept-alive tab coming back on
  // screen re-runs discovery, and wiping these meanwhile repainted every
  // model label and the picker with the default model until the refetch landed.
  const [sessionFacts, setSessionFacts] = useState<DiscoveredSessionFacts | null>(null);
  const [resume, setResume] = useState<ResumePoint>(NO_RESUME_POINT);
  // Discovery that resolved while the page was still loading: the seed waits for that load.
  const [pendingReseed, setPendingReseed] = useState<{
    sessionId: string;
    status: AgentSessionStatus | null;
    rootSeq: number;
  } | null>(null);
  const authUser = useAuthStore((state) => state.user);
  const accessGeneration = useAuthStore((state) => state.accessGeneration);
  const access = useMemo(() => taskConversationAccessForAuth(authUser, accessGeneration), [accessGeneration, authUser]);
  const sessionDiscoveryScopeKey = taskId && access ? `${taskId}:${access.principalKey}:${access.generation}` : null;

  const appendEnvelopes = useChatSessionStore((state) => state.appendEnvelopes);
  const appendMessageDelta = useChatSessionStore((state) => state.appendMessageDelta);
  const clearMessageDeltas = useChatSessionStore((state) => state.clearMessageDeltas);
  const setLiveActivity = useChatSessionStore((state) => state.setLiveActivity);
  const recordInstantReadDelivery = useChatSessionStore((state) => state.recordInstantReadDelivery);
  const rememberSentRequest = useChatSessionStore((state) => state.rememberSentRequest);
  const setStoreSession = useChatSessionStore((state) => state.setSessionId);
  const activateConversation = useTaskConversationStore((state) => state.activateTask);
  const retainConversation = useTaskConversationStore((state) => state.retainTask);
  const loadConversation = useTaskConversationStore((state) => state.loadLatest);
  const denyTaskAccess = useTaskConversationStore((state) => state.denyTaskAccess);
  const adoptSession = useTaskConversationStore((state) => state.adoptSession);
  const mergeLiveEnvelopes = useTaskConversationStore((state) => state.mergeLiveEnvelopes);
  const mergeOptimisticMessage = useTaskConversationStore((state) => state.mergeOptimisticMessage);
  const taskConversation = useTaskConversationContent(taskId ?? null);
  const authorized = canUseTaskConversationExecution(taskId, access, taskConversation);
  const discoverable = canDiscoverTaskSession(taskId, access, taskConversation);
  const accessDenied = taskConversation?.accessDenied === true;
  const adoptionGeneration = taskConversation?.adoptionGeneration ?? -1;
  const discoveryGenerationRef = useRef(0);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  const appendActiveEnvelopeBatch = useCallback(
    (envelopes: readonly AgentEventEnvelope[]) => {
      if (!taskId || !access || !isCurrentAuthorizedTask(taskId, access)) return;
      appendEnvelopes(envelopes);
      // One commit for the whole rAF frame. Merging per envelope published a
      // state update each time, which re-ran the full chat render cascade per
      // envelope and made the buffered batch above pointless.
      mergeLiveEnvelopes(taskId, access, envelopes);
    },
    [access, appendEnvelopes, mergeLiveEnvelopes, taskId],
  );
  const appendLiveEnvelope = useBufferedEnvelopeAppend(appendActiveEnvelopeBatch);

  useEffect(() => {
    if (!taskId || !access) return;
    // Held while this page shows the chat, so the store never evicts it under us.
    const release = retainConversation(taskId);
    activateConversation(taskId, access);
    void loadConversation(taskId, access);
    // The stream resumes only the active session; the page also holds earlier
    // sessions and anything that settled while the app was away. A short flip
    // whose stream kept flowing missed nothing, so it refetches nothing.
    const stopForeground = subscribeAppForeground((awayMs) => {
      if (shouldResumeOnReturn({ awayMs, ...readChatStream(sessionIdRef.current) })) {
        void loadConversation(taskId, access);
      }
    });
    return () => {
      stopForeground();
      release();
    };
  }, [access, activateConversation, loadConversation, retainConversation, taskId]);

  useEffect(() => {
    const discoveryGeneration = ++discoveryGenerationRef.current;
    if (!taskId || !access || !discoverable || !sessionDiscoveryScopeKey) {
      setSessionDiscovery(
        sessionDiscoveryScopeKey ? { scopeKey: sessionDiscoveryScopeKey, resolved: accessDenied } : null,
      );
      setSessionId(null);
      setInitialStatus(null);
      if (!taskId || !access || accessDenied) {
        setLocallySubmittedSessionId(null);
      }
      setStoreSession(null);
      return;
    }
    let cancelled = false;
    let stopWaitingForHistory: (() => void) | null = null;
    const discoveryAdoptionGeneration = useTaskConversationStore.getState().tasks[taskId]?.adoptionGeneration ?? 0;
    setSessionDiscovery({ scopeKey: sessionDiscoveryScopeKey, resolved: false });
    setSessionId(null);
    setResume(NO_RESUME_POINT);
    setPendingReseed(null);
    setInitialStatus(null);
    const adoptDiscovered = (result: Awaited<ReturnType<typeof getTaskSession>>) => {
      if (
        cancelled ||
        discoveryGenerationRef.current !== discoveryGeneration ||
        !isCurrentAuthorizedTask(taskId, access) ||
        !adoptSession(taskId, access, result.sessionId, discoveryAdoptionGeneration)
      ) {
        return;
      }
      const loaded = useTaskConversationStore.getState().tasks[taskId];
      // The newest version is the session's newest root user message, loaded or not.
      const rootSeq = result.versions.at(-1)?.seq ?? 0;
      setResume(
        result.sessionId
          ? resumePointFor(loaded?.items ?? [], result.sessionId, result.status, rootSeq)
          : NO_RESUME_POINT,
      );
      setPendingReseed(
        result.sessionId && loaded?.loadState !== "ready"
          ? { sessionId: result.sessionId, status: result.status, rootSeq }
          : null,
      );
      setSessionId(result.sessionId);
      setSessionDiscovery({ scopeKey: sessionDiscoveryScopeKey, resolved: true });
      setInitialStatus(result.status);
      setSessionFacts({
        scopeKey: sessionDiscoveryScopeKey,
        provider: result.provider,
        model: result.model,
        requestedEffort: result.requestedEffort,
      });
    };
    // Asked alongside the first page, but adopted only once that page
    // settles: adopting into an empty history would guess the session's epoch.
    void getTaskSession(taskId)
      .then((result) => {
        if (cancelled || discoveryGenerationRef.current !== discoveryGeneration) return;
        if (!isFirstHistoryPageLoading(taskId)) {
          adoptDiscovered(result);
          return;
        }
        stopWaitingForHistory = useTaskConversationStore.subscribe(() => {
          if (isFirstHistoryPageLoading(taskId)) return;
          stopWaitingForHistory?.();
          stopWaitingForHistory = null;
          adoptDiscovered(result);
        });
      })
      .catch((error: unknown) => {
        if (
          cancelled ||
          discoveryGenerationRef.current !== discoveryGeneration ||
          !isCurrentDiscoverableTask(taskId, access)
        ) {
          return;
        }
        if (isTaskConversationAccessLoss(error)) {
          setSessionDiscovery({ scopeKey: sessionDiscoveryScopeKey, resolved: true });
          denyTaskAccess(taskId, access);
          return;
        }
        setSessionDiscovery({ scopeKey: sessionDiscoveryScopeKey, resolved: true });
        // eslint-disable-next-line no-console
        console.warn("[useTaskConversationController] failed to load task session", error);
      });
    return () => {
      cancelled = true;
      stopWaitingForHistory?.();
    };
  }, [
    access,
    accessDenied,
    adoptSession,
    denyTaskAccess,
    discoverable,
    setLocallySubmittedSessionId,
    setStoreSession,
    sessionDiscoveryScopeKey,
    taskId,
  ]);

  // Only ever points the chat's store AT a session. Every page of this chat
  // (the chat and its view tabs) shares that store, and a page that is still
  // rediscovering — just mounted, or shown again from a kept-alive tab — has
  // no session for a moment; clearing on that wiped the reply the other page
  // was streaming. An unauthorized page clears it in the discovery effect.
  useEffect(() => {
    if (authorized && sessionId) setStoreSession(sessionId);
  }, [authorized, sessionId, setStoreSession]);

  const loadState = taskConversation?.loadState ?? null;
  useEffect(() => {
    // Final once the load settles: the page landed, or it failed (then the rule
    // reads whatever is loaded, 0 when nothing is).
    if (!pendingReseed || !taskId || (loadState !== "ready" && loadState !== "transient_error")) return;
    setPendingReseed(null);
    const items = useTaskConversationStore.getState().tasks[taskId]?.items ?? [];
    setResume(resumePointFor(items, pendingReseed.sessionId, pendingReseed.status, pendingReseed.rootSeq));
  }, [loadState, pendingReseed, taskId]);

  const callbacks = useMemo<AgentEventDispatchCallbacks>(
    () => ({
      onMessage: appendLiveEnvelope,
      onMessageDelta: appendMessageDelta,
      onMessageDeltaReset: clearMessageDeltas,
      onActivity: setLiveActivity,
      onThinking: appendLiveEnvelope,
      onToolUse: appendLiveEnvelope,
      onToolResult: appendLiveEnvelope,
      onAgentQuestion: appendLiveEnvelope,
      onAgentAnswer: appendLiveEnvelope,
      onFileWrite: appendLiveEnvelope,
      onSubAgent: appendLiveEnvelope,
      onLifecycle: appendLiveEnvelope,
      onBootNote: (envelope, _payload, metadata) => {
        recordInstantReadDelivery(
          envelope,
          resolveInstantReadDeliveryOrigin(metadata.origin, envelope.sessionId, locallySubmittedSessionId),
        );
        appendLiveEnvelope(envelope);
      },
      onError: appendLiveEnvelope,
      onCompactBoundary: appendLiveEnvelope,
    }),
    [
      appendLiveEnvelope,
      appendMessageDelta,
      clearMessageDeltas,
      locallySubmittedSessionId,
      recordInstantReadDelivery,
      setLiveActivity,
    ],
  );

  const onSent = useCallback(
    (result: TaskConversationSentResult) => {
      if (
        !taskId ||
        !access ||
        !authUser ||
        !isCurrentAuthorizedTask(taskId, access) ||
        !adoptSession(taskId, access, result.sessionId, adoptionGeneration)
      ) {
        return;
      }
      // A send supersedes a session lookup still in flight on this page: its answer
      // predates the send and would put back the pre-send status and resume point.
      discoveryGenerationRef.current += 1;
      setInitialStatusEpoch((epoch) => epoch + 1);
      if (sessionDiscoveryScopeKey) setSessionDiscovery({ scopeKey: sessionDiscoveryScopeKey, resolved: true });
      setInitialStatus(result.queued ? "running" : "queued");
      // A new session has nothing loaded yet, so its stream replays from the start.
      if (result.sessionId !== sessionId) {
        setResume(NO_RESUME_POINT);
        setPendingReseed(null);
      }
      setSessionId(result.sessionId);
      setStoreSession(result.sessionId);
      setLocallySubmittedSessionId(result.sessionId);
      if (result.idempotencyKey) {
        rememberSentRequest(result.messageId, {
          idempotencyKey: result.idempotencyKey,
          sentAtMs: result.sentAtMs ?? Date.now(),
        });
      }
      // A follow-up the server queued behind a running turn joins the
      // conversation when its own turn starts; the composer shows it until then.
      if (result.queued) return;
      mergeOptimisticMessage(taskId, access, {
        id: result.messageId,
        sessionId: result.sessionId,
        text: result.content,
        createdAt: new Date().toISOString(),
        author: {
          id: authUser.id,
          name: authUser.name,
          avatarUrl: authUser.avatarUrl,
        },
      });
    },
    [
      access,
      adoptionGeneration,
      adoptSession,
      authUser,
      mergeOptimisticMessage,
      rememberSentRequest,
      setLocallySubmittedSessionId,
      setStoreSession,
      sessionDiscoveryScopeKey,
      sessionId,
      taskId,
    ],
  );

  const onSessionReset = useCallback((status: AgentSessionStatus | null) => {
    setInitialStatusEpoch((epoch) => epoch + 1);
    setInitialStatus(status);
  }, []);

  const onMessageReset = useCallback(
    (resetSessionId: string, status: AgentSessionStatus | null) => {
      onSessionReset(status);
      if (!taskId) return;
      const items = useTaskConversationStore.getState().tasks[taskId]?.items ?? [];
      setResume(resumePointFor(items, resetSessionId, status));
    },
    [onSessionReset, taskId],
  );

  const executionSessionId = authorized ? sessionId : null;
  const facts = currentSessionFacts(sessionFacts, sessionDiscoveryScopeKey, accessDenied);
  const sessionDiscoveryResolved =
    sessionDiscoveryScopeKey !== null &&
    sessionDiscovery?.scopeKey === sessionDiscoveryScopeKey &&
    sessionDiscovery.resolved;
  return {
    sessionId: executionSessionId,
    sessionDiscoveryResolved,
    providerSessionId: pendingReseed ? null : executionSessionId,
    providerResume: pendingReseed || !sessionDiscoveryResolved ? PENDING_RESUME_POINT : resume,
    initialStatus: authorized ? initialStatus : null,
    initialStatusEpoch,
    activeSessionProvider: facts?.provider ?? null,
    activeSessionModel: facts?.model ?? null,
    activeSessionRequestedEffort: facts?.requestedEffort ?? null,
    locallySubmittedSessionId: authorized ? locallySubmittedSessionId : null,
    access,
    callbacks,
    onSent,
    onSessionReset,
    onMessageReset,
  };
}

export interface DiscoveredSessionFacts {
  scopeKey: string;
  provider: AgentProvider | null;
  model: AgentModelId | null;
  requestedEffort: AgentReasoningEffort | null;
}

/**
 * The discovered session's provider, model, and effort while they still
 * describe this chat for this viewer: same task, principal, and access
 * generation, and access not denied. They are labels, not an execution grant,
 * so they do not wait for this page to become the active conversation again.
 */
export function currentSessionFacts(
  facts: DiscoveredSessionFacts | null,
  scopeKey: string | null,
  accessDenied: boolean,
): DiscoveredSessionFacts | null {
  return !accessDenied && scopeKey !== null && facts?.scopeKey === scopeKey ? facts : null;
}

function isCurrentAuthorizedTask(taskId: string, access: TaskConversationAccess): boolean {
  const state = useTaskConversationStore.getState();
  return canUseTaskConversationExecution(taskId, access, state.tasks[taskId] ?? null);
}

function isCurrentDiscoverableTask(taskId: string, access: TaskConversationAccess): boolean {
  const state = useTaskConversationStore.getState();
  return canDiscoverTaskSession(taskId, access, state.tasks[taskId] ?? null);
}

function isFirstHistoryPageLoading(taskId: string): boolean {
  return useTaskConversationStore.getState().tasks[taskId]?.loadState === "initial_loading";
}

/**
 * Whether a mounted chat page may ask for its session: this viewer's history
 * request for the task exists and access was not denied. Unlike execution it
 * does not wait for the first page, so both requests run side by side.
 */
export function canDiscoverTaskSession(
  taskId: string | undefined,
  access: TaskConversationAccess | null,
  task: TaskConversationTaskState | null,
): boolean {
  return Boolean(
    taskId &&
      access &&
      task?.principalKey === access.principalKey &&
      task.accessGeneration === access.generation &&
      !task.accessDenied &&
      task.loadState !== "idle",
  );
}

/**
 * Whether a mounted chat page may adopt and stream its session: its task's
 * history loaded for this viewer and access was not denied. Every page decides
 * for its own task, so two chats on screen side by side both run; each chat's
 * live state lives in its own `ChatSessionScope` store, and a page hidden in a
 * kept-alive tab holds nothing, because hiding pauses its effects.
 */
export function canUseTaskConversationExecution(
  taskId: string | undefined,
  access: TaskConversationAccess | null,
  task: TaskConversationTaskState | null,
): boolean {
  return canDiscoverTaskSession(taskId, access, task) && task?.loadState !== "initial_loading";
}

function useBufferedEnvelopeAppend(
  appendEnvelopes: (envelopes: readonly AgentEventEnvelope[]) => void,
): (envelope: AgentEventEnvelope) => void {
  const bufferRef = useRef<AgentEventEnvelope[]>([]);
  const frameRef = useRef<number | null>(null);

  const flush = useCallback(() => {
    frameRef.current = null;
    const batch = bufferRef.current;
    if (batch.length === 0) return;
    bufferRef.current = [];
    appendEnvelopes(batch);
  }, [appendEnvelopes]);

  useEffect(
    () => () => {
      if (frameRef.current !== null) {
        window.cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
      flush();
    },
    [flush],
  );

  return useCallback(
    (envelope: AgentEventEnvelope) => {
      bufferRef.current.push(envelope);
      if (frameRef.current === null) frameRef.current = window.requestAnimationFrame(flush);
    },
    [flush],
  );
}
