import {
  createContext,
  type ReactElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import {
  AGENT_ACTIVITY_EVENT,
  AGENT_MESSAGE_DELTA_EVENT,
  AGENT_SESSION_KEEPALIVE_EVENT,
  type AgentEventEnvelope,
  type AgentSessionStatus,
  parseAgentActivityEvent,
  parseAgentEventEnvelope,
  parseAgentMessageDeltaEvent,
} from "../api/agent-session";
import { snakeToCamel } from "../api/case";
import { type InstantReadDeliveryOrigin, isInstantReadNoteEnvelope } from "../lib/instant-read-boot";
import { STORAGE_KEYS } from "../lib/storage-keys";
import { MESSAGE_RECAP_EVENT_TYPE, parseMessageRecapEvent, useMessageRecapStore } from "../stores/message-recap-store";
import {
  parseMessageResultEvent,
  reconcileMessageResults,
  TURN_RESULT_EVENT_TYPE,
  useMessageResultStore,
} from "../stores/message-result-store";
import {
  type AgentEventDispatchCallbacks,
  createDispatchState,
  type DispatchState,
  dispatchAgentEvent,
} from "./agent-event-dispatch";
import { defaultSessionProbeRequest, defaultSseUrl } from "./agent-session-sse-url";
import {
  type ChatStreamLiveness,
  EVENT_STREAM_SILENT_STALE_MS,
  registerChatStream,
  shouldRecoverSilentStream,
  shouldResumeOnReturn,
  subscribeAppForeground,
} from "./foreground-recovery";
import { openSeqWatermark, type SeqWatermark } from "./seq-watermark";
import { publishSessionLeader, useSessionLeader, withdrawSessionLeader } from "./session-leader";

export { EVENT_STREAM_SILENT_STALE_MS } from "./foreground-recovery";

/**
 * AgentSessionProvider — the ONE SSE orchestrator for v2 chat envelopes.
 *
 * Mirrors `RunLifecycleProvider` for v1 runs but bound to a chat session
 * id (one per task). Responsibilities:
 *
 *   1. EventSource on `/agent/sessions/:id/events`. Browser-native
 *      `Last-Event-ID` resume keeps us robust to reconnects; we layer
 *      seq-watermark dedup on top to drop stale replays after a flap. The
 *      watermark is this provider's own: two providers mounted for the same
 *      session (a chat tab and a view tab of that chat) each apply every
 *      event, instead of one dropping what the other already applied.
 *   2. Schema validation at the boundary via `parseAgentEventEnvelope`
 *      (AGENTS.md — no shallow typeguards on LLM-sourced JSON).
 *   3. Fan-out to the supplied `callbacks` via `agent-event-dispatch.ts`.
 *      Consumers MUST NOT open parallel EventSources — extend the
 *      dispatcher instead (AGENTS.md § Conditional gotchas race).
 *
 * The Provider intentionally stores zero envelope history of its own —
 * the chat-store / files-panel / iframe drive their own state from
 * dispatcher callbacks. This keeps render thrash off the provider.
 */

const INITIAL_RECONNECT_MS = 3_000;
const MAX_RECONNECT_MS = 30_000;
/** Do not let a status request after a stream error suppress later recovery forever. */
export const STREAM_STATUS_PROBE_TIMEOUT_MS = 5_000;
/** How soon a silent stream is checked again while the chat is hidden or still hearing events. */
export const SILENT_STREAM_CHECK_INTERVAL_MS = 5_000;
const ACTIVE_REPLAY_STATUSES: ReadonlySet<AgentSessionStatus> = new Set([
  "queued",
  "running",
  "compacting",
  "awaiting_user",
]);

interface BufferedReplayEnvelope {
  envelope: AgentEventEnvelope;
  seq: number | undefined;
}

interface ReplaySeedScope {
  sessionId: string | null;
  initialStatus: AgentSessionStatus | null;
  initialStatusEpoch: number;
}

export type AgentConnectionStatus = "idle" | "connecting" | "connected" | "reconnecting" | "disconnected";
export type AgentResumeFailure = "auth_expired" | "chat_ended" | "connection_lost";
export type AgentResumeStatusProbe = (
  sessionId: string,
  token: string | null,
) => number | null | Promise<number | null>;

/**
 * Consecutive failed stream attempts before the chat stops retrying and says so.
 *
 * With the 3s→30s backoff above this is ~3m45s of retrying, which comfortably
 * covers a Wi-Fi handoff, a VPN reconnect, or a worker redeploy, while keeping
 * a permanent failure bounded: production logged ~240 unattended retries in two
 * hours from a single tab, all of them behind a spinner the user could not
 * dismiss. Returning to the app grants a fresh budget.
 */
export const MAX_CONSECUTIVE_STREAM_FAILURES = 10;

/**
 * Decide what a failed stream attempt means, given the probed HTTP status.
 *
 * `EventSource` collapses "expired sign-in", "chat is gone", and "the network
 * blinked" into one status-free `error` event, so the status probe is the only
 * signal that can tell a retry apart from a permanent failure. Anything that a
 * later attempt could plausibly recover from stays retryable until the budget
 * is spent.
 */
export function resolveStreamFailureOutcome(input: {
  status: number | null;
  consecutiveFailures: number;
}): AgentResumeFailure | "retry" {
  // No token refresh path exists for Studio sessions (fixed 30-day rows), so a
  // rejected credential can only be resolved by signing in again.
  if (input.status === 401 || input.status === 403) return "auth_expired";
  if (input.status === 404) return "chat_ended";
  return input.consecutiveFailures >= MAX_CONSECUTIVE_STREAM_FAILURES ? "connection_lost" : "retry";
}

/** Where the server's replay ended, from the `replay_complete` payload (`{ after_seq }`); 0 when it is missing or malformed. */
function replayBoundarySeq(data: unknown): number {
  if (typeof data !== "string") return 0;
  try {
    const parsed: unknown = JSON.parse(data);
    const seq = typeof parsed === "object" && parsed !== null ? (parsed as { after_seq?: unknown }).after_seq : null;
    return typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0 ? seq : 0;
  } catch {
    return 0;
  }
}

function resolveBoundedResumeStatusProbe(probe: Promise<number | null>): Promise<number | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (status: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(status);
    };
    const timeout = setTimeout(() => finish(null), STREAM_STATUS_PROBE_TIMEOUT_MS);
    void probe.then(finish, () => finish(null));
  });
}

interface AgentSessionContextValue {
  connectionStatus: AgentConnectionStatus;
  sessionId: string | null;
  /** Latest lifecycle status seen on the wire. Null until first lifecycle envelope. */
  sessionStatus: AgentSessionStatus | null;
  /** Monotonic revision for accepted live status envelopes; replay and token deltas do not advance it. */
  liveStatusRevision: number;
  /** True after persisted SSE history has been replayed and following events are live. */
  isReplayComplete: boolean;
  /**
   * Terminal stream result: the chat stopped retrying and needs the user. Set
   * from the bounded status probe (expired sign-in, removed chat) or when the
   * retry budget runs out; cleared again once a stream actually opens.
   */
  resumeFailure: AgentResumeFailure | null;
  /** epoch ms of the last live (post-replay) envelope; 0 until one arrives. */
  getLastLiveActivityAt: () => number;
  /**
   * True when this provider follows another page's stream (a view tab beside
   * its chat) instead of running its own: the values above are the chat's, and
   * one-shot side effects (completion chime, haptics) belong to the chat.
   */
  following: boolean;
}

const AgentSessionContext = createContext<AgentSessionContextValue | null>(null);

export function useAgentSession(): AgentSessionContextValue {
  const ctx = useContext(AgentSessionContext);
  if (!ctx) throw new Error("useAgentSession must be used inside <AgentSessionProvider>");
  return ctx;
}

export interface AgentSessionProviderProps {
  sessionId: string | null;
  /** Authoritative REST status captured with session discovery before replay starts. */
  initialStatus?: AgentSessionStatus | null;
  /** Monotonic accepted-send epoch so repeated identical status seeds remain observable. */
  initialStatusEpoch?: number;
  /**
   * Seq the stream resumes after because the loaded history already holds
   * every row up to it. Seeds each stream's own watermark when it opens (a
   * view tab that stops following opens at it too). A later value does not
   * reconnect an open stream: one that already started lower replays more.
   */
  resumeAfterSeq?: number;
  /** Subscribe to envelope-type fan-out. Stable identity assumed (memoize at caller). */
  callbacks: AgentEventDispatchCallbacks;
  children: ReactNode;
  /** Bearer token / access_token query param. Default reads from localStorage. */
  accessToken?: string;
  /** Override the SSE URL constructor for tests. */
  sseUrlBuilder?: (sessionId: string, token: string | null, afterSeq: number) => string;
  /**
   * Reads the HTTP status before the stream is retried after an `EventSource`
   * error. EventSource collapses 401 and 404 into its generic error event, so a
   * bounded probe is the only way to stop an expired or removed chat from
   * reconnecting forever.
   */
  resumeStatusProbe?: AgentResumeStatusProbe;
  /**
   * Side-channel SSE events (named SSE events that don't live in
   * `agent_messages`). Currently used for `task_renamed` after Haiku
   * regenerates the task title from full chat history.
   */
  onSideEvent?: (event: { type: string; payload: Record<string, unknown> }) => void;
  /**
   * Shares this provider's live state under this key (the task id) with other
   * pages of the same chat — see `session-leader.ts`.
   */
  shareKey?: string | null;
  /**
   * Follow the provider leading `shareKey` instead of opening a stream. Set by
   * a view tab whose chat is on screen in another pane; until that chat
   * publishes, this provider shows its own idle state seeded by `initialStatus`.
   */
  follow?: boolean;
}

export function AgentSessionProvider({
  sessionId,
  initialStatus = null,
  initialStatusEpoch = 0,
  resumeAfterSeq = 0,
  callbacks,
  children,
  accessToken,
  sseUrlBuilder,
  resumeStatusProbe = defaultResumeStatusProbe,
  onSideEvent,
  shareKey = null,
  follow = false,
}: AgentSessionProviderProps): ReactElement {
  const following = follow && shareKey !== null;
  const leader = useSessionLeader<AgentSessionContextValue>(following ? shareKey : null);
  const ownerRef = useRef<symbol>(Symbol("agent-session-provider"));
  // A follower never subscribes: the chat beside it applies every event once.
  const streamSessionId = following ? null : sessionId;
  const [connectionStatus, setConnectionStatus] = useState<AgentConnectionStatus>(sessionId ? "connecting" : "idle");
  const [sessionStatus, setSessionStatus] = useState<AgentSessionStatus | null>(initialStatus);
  const [liveStatusRevision, setLiveStatusRevision] = useState(0);
  const [isReplayComplete, setIsReplayComplete] = useState(false);
  const [resumeFailure, setResumeFailure] = useState<AgentResumeFailure | null>(null);

  if (import.meta.env.DEV && typeof window !== "undefined") {
    const devStatusHooks = window as unknown as {
      __forceSessionStatus?: (s: AgentSessionStatus | null) => void; // can't reach root cause because: DEV-only status injection is the root test hook.
    };
    devStatusHooks.__forceSessionStatus = setSessionStatus; // can't reach root cause because: DEV-only status injection is the root test hook.
  }

  const eventSourceRef = useRef<EventSource | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectDelayRef = useRef(INITIAL_RECONNECT_MS);
  const dispatchStateRef = useRef<DispatchState>(createDispatchState());
  /** What THIS provider's current stream lifetime has applied; opened per session effect. */
  const watermarkRef = useRef<SeqWatermark | null>(null);
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;
  const resumeAfterSeqRef = useRef(resumeAfterSeq);
  resumeAfterSeqRef.current = resumeAfterSeq;
  const onSideEventRef = useRef(onSideEvent);
  onSideEventRef.current = onSideEvent;
  const replayingRef = useRef(false);
  const replayBufferRef = useRef<BufferedReplayEnvelope[]>([]);
  const failedEnvelopeSeqRef = useRef<number | null>(null);
  // Instant Read notes this subscriber applied, by id (see `dispatchEnvelope`).
  const appliedInstantReadIdsRef = useRef(new Set<string>());
  const statusProbeInFlightRef = useRef(false);
  const consecutiveStreamFailuresRef = useRef(0);
  const lastLiveActivityRef = useRef(0);
  const getLastLiveActivityAt = useCallback(() => lastLiveActivityRef.current, []);
  // Once the first replay has completed and chat is shown, a reconnect must not
  // flash the skeleton back on: the resume replay is small and its events are
  // deduped by the watermark, so we keep chat visible while it streams.
  const hasCompletedReplayRef = useRef(false);
  const replaySeedScopeRef = useRef<ReplaySeedScope | null>(null);
  // Surface ONE user-visible warning per session when an envelope is
  // dropped due to schema drift; subsequent drops only console.warn.
  const schemaWarningSurfacedRef = useRef(false);

  const dispatchEnvelope = useCallback(
    (
      envelope: AgentEventEnvelope,
      seq: number | undefined,
      origin: InstantReadDeliveryOrigin = "live",
    ): AgentSessionStatus | null => {
      const watermark = watermarkRef.current;
      const finiteSeq = typeof seq === "number" && Number.isFinite(seq) ? seq : null;
      // An Instant Read note may land after the turn's first rows, in the slot the
      // worker kept for it above them, so it can arrive below the watermark. It is
      // applied once per id instead (the store places it by seq).
      const instantReadNote = isInstantReadNoteEnvelope(envelope);
      if (instantReadNote && appliedInstantReadIdsRef.current.has(envelope.id)) return null;
      if (!instantReadNote && finiteSeq !== null && finiteSeq <= (watermark?.current() ?? 0)) return null;
      // A failed seq is a hard barrier. Later events must be replayed after it,
      // never used to advance the max watermark past the missing boundary.
      if (finiteSeq !== null && failedEnvelopeSeqRef.current !== null && finiteSeq > failedEnvelopeSeqRef.current) {
        return null;
      }
      // Dispatch first: advancing before the canonical callback commits the
      // event to UI state can make a failed boundary disappear forever on
      // reconnect.
      try {
        dispatchAgentEvent(dispatchStateRef.current, envelope, callbacksRef.current, origin);
      } catch (error) {
        if (finiteSeq !== null) {
          failedEnvelopeSeqRef.current =
            failedEnvelopeSeqRef.current === null ? finiteSeq : Math.min(failedEnvelopeSeqRef.current, finiteSeq);
        }
        throw error;
      }
      if (finiteSeq !== null && failedEnvelopeSeqRef.current === finiteSeq) failedEnvelopeSeqRef.current = null;
      if (instantReadNote) appliedInstantReadIdsRef.current.add(envelope.id);
      watermark?.advance(seq);
      if (envelope.content.type === "lifecycle") return envelope.content.status;
      if (envelope.content.type === "compact_boundary" && envelope.content.trigger === "manual") return "idle";
      return null;
    },
    [],
  );

  const handleEnvelope = useCallback(
    (raw: unknown, eventId: string | null) => {
      let envelope: AgentEventEnvelope;
      try {
        envelope = parseAgentEventEnvelope(snakeToCamel(raw));
      } catch (err) {
        if (!schemaWarningSurfacedRef.current) {
          schemaWarningSurfacedRef.current = true;
          // eslint-disable-next-line no-console
          console.error("[AgentSessionProvider] dropping malformed SSE event", err, raw);
        }
        return;
      }
      const seq = eventId !== null ? Number(eventId) : envelope.seq;
      if (replayingRef.current) {
        if (
          typeof seq === "number" &&
          Number.isFinite(seq) &&
          seq <= (watermarkRef.current?.current() ?? 0) &&
          !isInstantReadNoteEnvelope(envelope)
        ) {
          return;
        }
        replayBufferRef.current.push({ envelope, seq });
        return;
      }
      lastLiveActivityRef.current = Date.now();
      const nextStatus = dispatchEnvelope(envelope, seq);
      if (nextStatus !== null) {
        setSessionStatus(nextStatus);
        setLiveStatusRevision((revision) => revision + 1);
      }
    },
    [dispatchEnvelope],
  );

  const teardown = useCallback(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const scheduleReconnect = useCallback((connectFn: () => void) => {
    const delay = reconnectDelayRef.current;
    reconnectDelayRef.current = Math.min(delay * 2, MAX_RECONNECT_MS);
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = setTimeout(connectFn, delay);
    setConnectionStatus("reconnecting");
  }, []);

  useEffect(() => {
    const previousReplaySeedScope = replaySeedScopeRef.current;
    const sessionScopeChanged = previousReplaySeedScope === null || previousReplaySeedScope.sessionId !== sessionId;
    const replaySeedChanged =
      previousReplaySeedScope === null ||
      sessionScopeChanged ||
      previousReplaySeedScope.initialStatus !== initialStatus ||
      previousReplaySeedScope.initialStatusEpoch !== initialStatusEpoch;
    if (!replaySeedChanged) return;

    replaySeedScopeRef.current = { sessionId, initialStatus, initialStatusEpoch };
    setSessionStatus(initialStatus);
    if (sessionScopeChanged) {
      hasCompletedReplayRef.current = false;
      setIsReplayComplete(false);
      setResumeFailure(null);
    }
    if (previousReplaySeedScope !== null) {
      setLiveStatusRevision((revision) => revision + 1);
    }
  }, [sessionId, initialStatus, initialStatusEpoch]);

  useEffect(() => {
    const sessionId = streamSessionId;
    if (!sessionId) {
      setConnectionStatus("idle");
      setIsReplayComplete(false);
      setResumeFailure(null);
      replayingRef.current = false;
      replayBufferRef.current = [];
      failedEnvelopeSeqRef.current = null;
      teardown();
      return;
    }

    dispatchStateRef.current = createDispatchState();
    const watermark = openSeqWatermark(`chat:${sessionId}`);
    // The loaded history already holds every row up to the seed.
    watermark.advance(resumeAfterSeqRef.current);
    watermarkRef.current = watermark;
    appliedInstantReadIdsRef.current = new Set();
    setConnectionStatus("connecting");
    replayingRef.current = true;
    replayBufferRef.current = [];
    failedEnvelopeSeqRef.current = null;
    statusProbeInFlightRef.current = false;
    consecutiveStreamFailuresRef.current = 0;
    // An async status probe belongs to this session effect only. A chat
    // switch disposes the effect before its probe can complete, so its late
    // status must never tear down the newly selected chat's EventSource.
    let disposed = false;
    // Liveness of the current EventSource. Each connect() starts a fresh
    // window; nothing counts as silence until that stream's first keepalive
    // proves the server sends them (an older worker only sends comments).
    let lastSignalAt = Date.now();
    let heartbeatSeen = false;
    let silenceTimer: ReturnType<typeof setTimeout> | null = null;
    // Replies with a live text preview on the current stream, and replies whose
    // preview was kept through a reconnect. Text sent while a stream is being
    // replaced is lost, so a kept preview stops growing rather than splice a gap
    // into its sentence; the durable message replaces it when it lands.
    const previewMessageIds = new Set<string>();
    const keptPreviewMessageIds = new Set<string>();
    function clearSilenceCheck(): void {
      if (silenceTimer !== null) clearTimeout(silenceTimer);
      silenceTimer = null;
    }
    // Armed by each keepalive, so only a stream that has proven the server
    // sends them is ever checked for silence.
    function armSilenceCheck(delayMs: number): void {
      clearSilenceCheck();
      silenceTimer = setTimeout(checkSilence, delayMs);
    }

    function connect(keepPreviews = false): void {
      if (!sessionId || disposed) return;
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
      if (keepPreviews) {
        for (const messageId of previewMessageIds) keptPreviewMessageIds.add(messageId);
      } else {
        callbacksRef.current.onMessageDeltaReset?.(sessionId);
        keptPreviewMessageIds.clear();
      }
      previewMessageIds.clear();
      // Don't hide chat on reconnect — only the very first replay gates the
      // skeleton. Resume the stream from the highest seq we've processed so the
      // backend replays the tail, not the whole transcript from 0.
      if (!hasCompletedReplayRef.current) setIsReplayComplete(false);
      replayingRef.current = true;
      replayBufferRef.current = [];
      const token = accessToken ?? readAccessToken();
      const afterSeq = watermark.current();
      const url = (sseUrlBuilder ?? defaultSseUrl)(sessionId, token, afterSeq);
      const es = new EventSource(url, { withCredentials: true });
      eventSourceRef.current = es;
      lastSignalAt = Date.now();
      heartbeatSeen = false;
      clearSilenceCheck();
      const markAlive = (): void => {
        if (eventSourceRef.current === es) lastSignalAt = Date.now();
      };
      const reconnectAfterDispatchFailure = (): void => {
        if (eventSourceRef.current !== es) return;
        callbacksRef.current.onMessageDeltaReset?.(sessionId);
        es.close();
        eventSourceRef.current = null;
        scheduleReconnect(connect);
      };

      es.addEventListener("open", () => {
        if (eventSourceRef.current !== es) return;
        markAlive();
        setConnectionStatus("connected");
        reconnectDelayRef.current = INITIAL_RECONNECT_MS;
        // An accepted stream is the only proof the chat is reachable again, so
        // it is also the only thing that refills the retry budget and clears a
        // previously surfaced failure banner.
        consecutiveStreamFailuresRef.current = 0;
        setResumeFailure(null);
      });

      es.addEventListener("message", (ev: MessageEvent<string>) => {
        if (eventSourceRef.current !== es) return;
        markAlive();
        let parsed: unknown;
        try {
          parsed = JSON.parse(ev.data) as unknown;
        } catch (err) {
          // eslint-disable-next-line no-console
          console.warn("[AgentSessionProvider] JSON parse failed for SSE data", err);
          return;
        }
        try {
          handleEnvelope(parsed, ev.lastEventId || null);
        } catch (err) {
          // eslint-disable-next-line no-console
          console.warn("[AgentSessionProvider] SSE envelope dispatch failed; reconnecting", err);
          reconnectAfterDispatchFailure();
        }
      });

      es.addEventListener(AGENT_MESSAGE_DELTA_EVENT, (ev: MessageEvent<string>) => {
        if (eventSourceRef.current !== es) return;
        markAlive();
        try {
          const event = parseAgentMessageDeltaEvent(snakeToCamel(JSON.parse(ev.data) as unknown));
          if (replayingRef.current || event.sessionId !== sessionId) return;
          if (keptPreviewMessageIds.has(event.messageId)) return;
          previewMessageIds.add(event.messageId);
          lastLiveActivityRef.current = Date.now();
          dispatchAgentEvent(dispatchStateRef.current, event, callbacksRef.current);
        } catch (err) {
          // eslint-disable-next-line no-console
          console.warn("[AgentSessionProvider] message.delta parse failed", err);
        }
      });

      // Live-only phase (thinking, a tool starting) before the durable row lands.
      es.addEventListener(AGENT_ACTIVITY_EVENT, (ev: MessageEvent<string>) => {
        if (eventSourceRef.current !== es) return;
        markAlive();
        try {
          const event = parseAgentActivityEvent(snakeToCamel(JSON.parse(ev.data) as unknown));
          if (replayingRef.current || event.sessionId !== sessionId) return;
          lastLiveActivityRef.current = Date.now();
          dispatchAgentEvent(dispatchStateRef.current, event, callbacksRef.current);
        } catch (err) {
          // eslint-disable-next-line no-console
          console.warn("[AgentSessionProvider] agent.activity parse failed", err);
        }
      });

      es.addEventListener("replay_complete", (ev?: MessageEvent<string>) => {
        if (eventSourceRef.current !== es) return;
        markAlive();
        replayingRef.current = false;
        // A connection resumes after replies already delivered (a reconnect after the last watermark, the first
        // one after the loaded history), and the server sends side events only once replay is over, so a card
        // written before the stream attached never arrives as an event: read the stored results back for the
        // replies of the window behind the resume point and the window behind where replay ended (`after_seq`).
        // The same read returns an Instant Read note that landed below the resume
        // point while this stream was away (the server replays only above it).
        const adoptMissedInstantRead = (envelope: AgentEventEnvelope) => {
          if (eventSourceRef.current !== es || !isInstantReadNoteEnvelope(envelope)) return;
          dispatchEnvelope(envelope, envelope.seq, "replay");
        };
        void reconcileMessageResults(
          sessionId,
          afterSeq,
          undefined,
          replayBoundarySeq(ev?.data),
          adoptMissedInstantRead,
        ).catch((err: unknown) => {
          // eslint-disable-next-line no-console
          console.warn("[AgentSessionProvider] result reconcile failed", err);
        });
        const replayBatch = replayBufferRef.current;
        let replayStatus: AgentSessionStatus | null = null;
        try {
          for (const { envelope, seq } of replayBatch) {
            const nextStatus = dispatchEnvelope(envelope, seq, "replay");
            if (nextStatus !== null) replayStatus = nextStatus;
          }
        } catch (err) {
          replayingRef.current = true;
          // eslint-disable-next-line no-console
          console.warn("[AgentSessionProvider] replay dispatch failed; reconnecting", err);
          reconnectAfterDispatchFailure();
          return;
        }
        replayBufferRef.current = [];
        // On first replay, a REST compaction claim outranks absent or terminal
        // history, while a replayed active lifecycle is the stronger signal.
        // Reconnects never reapply the discovery seed after live state moved on.
        if (
          !hasCompletedReplayRef.current &&
          initialStatus === "compacting" &&
          (replayStatus === null || !ACTIVE_REPLAY_STATUSES.has(replayStatus))
        ) {
          setSessionStatus(initialStatus);
        } else if (replayStatus !== null) setSessionStatus(replayStatus);
        hasCompletedReplayRef.current = true;
        setIsReplayComplete(true);
      });

      es.addEventListener(AGENT_SESSION_KEEPALIVE_EVENT, () => {
        if (eventSourceRef.current !== es) return;
        markAlive();
        heartbeatSeen = true;
        armSilenceCheck(EVENT_STREAM_SILENT_STALE_MS + 1);
      });

      es.addEventListener("task_renamed", (ev: MessageEvent<string>) => {
        try {
          const payload = JSON.parse(ev.data) as Record<string, unknown>;
          onSideEventRef.current?.({ type: "task_renamed", payload });
        } catch (err) {
          // eslint-disable-next-line no-console
          console.warn("[AgentSessionProvider] task_renamed parse failed", err);
        }
      });

      // Studio's recap under a reply that closes a long stretch, written after the turn settled.
      es.addEventListener(MESSAGE_RECAP_EVENT_TYPE, (ev: MessageEvent<string>) => {
        try {
          const parsed = parseMessageRecapEvent(JSON.parse(ev.data));
          if (parsed) useMessageRecapStore.getState().setRecap(parsed.messageId, parsed.recap);
        } catch (err) {
          // eslint-disable-next-line no-console
          console.warn("[AgentSessionProvider] message_recap parse failed", err);
        }
      });

      // What the turn made (site, deck, images), written after the turn settled; the chat draws it as a card.
      es.addEventListener(TURN_RESULT_EVENT_TYPE, (ev: MessageEvent<string>) => {
        try {
          const parsed = parseMessageResultEvent(JSON.parse(ev.data));
          if (parsed) useMessageResultStore.getState().setResult(parsed.messageId, parsed.result);
        } catch (err) {
          // eslint-disable-next-line no-console
          console.warn("[AgentSessionProvider] message_result parse failed", err);
        }
      });

      // Cost guardrail (cost lever #4) — mirrors backend SESSION_COST_WARNING_EVENT.
      // `warn` is advisory; `hard` accompanies an automatic stop. Surface a toast
      // and forward to any side-event consumer.
      es.addEventListener("session_cost_warning", (ev: MessageEvent<string>) => {
        try {
          const payload = JSON.parse(ev.data) as { level?: string; costUsd?: number; thresholdUsd?: number };
          const cost = typeof payload.costUsd === "number" ? `$${payload.costUsd.toFixed(2)}` : "the limit";
          if (payload.level === "hard") {
            toast.error(`This chat was stopped — cost reached ${cost}. Start a new chat or compact to continue.`);
          } else {
            toast.warning(`This chat has cost ${cost}. Consider compacting the context to lower cost.`);
          }
          onSideEventRef.current?.({ type: "session_cost_warning", payload: payload as Record<string, unknown> });
        } catch (err) {
          // eslint-disable-next-line no-console
          console.warn("[AgentSessionProvider] session_cost_warning parse failed", err);
        }
      });

      es.addEventListener("error", () => {
        if (eventSourceRef.current !== es) return;
        // EventSource auto-reconnects, but the browser is conservative.
        // Force-close + manual exponential backoff matches v1 behaviour.
        callbacksRef.current.onMessageDeltaReset?.(sessionId);
        es.close();
        eventSourceRef.current = null;
        setConnectionStatus("reconnecting");
        consecutiveStreamFailuresRef.current += 1;
        // The error event carries no status, so retrying blind is what let an
        // expired session reconnect every 30s for hours behind a spinner that
        // never resolved. Probe first, then decide: retry, or stop and say why.
        runStatusProbe((status) => {
          // The user came back meanwhile and a fresh stream already replaced
          // this one; it reports its own failure if it has one.
          if (eventSourceRef.current !== null) return;
          const outcome = resolveStreamFailureOutcome({
            status,
            consecutiveFailures: consecutiveStreamFailuresRef.current,
          });
          if (outcome !== "retry") {
            terminateStream(outcome);
            return;
          }
          // A retryable failure keeps the escalating backoff: only a stream
          // that actually opens earns a reset.
          scheduleReconnect(connect);
        });
      });
    }

    /** Tear the stream down for good and tell the user which failure it was. */
    const terminateStream = (failure: AgentResumeFailure): void => {
      teardown();
      setConnectionStatus("disconnected");
      setResumeFailure(failure);
    };

    /**
     * One bounded status probe at a time after a stream error. Two concurrent
     * probes could both decide to reconnect and leave two EventSources on the
     * same session.
     */
    const runStatusProbe = (onStatus: (status: number | null) => void): boolean => {
      if (statusProbeInFlightRef.current) return false;
      statusProbeInFlightRef.current = true;
      const token = accessToken ?? readAccessToken();
      let probeResult: number | null | Promise<number | null>;
      try {
        probeResult = resumeStatusProbe(sessionId, token);
      } catch {
        probeResult = null;
      }
      const settle = (status: number | null): void => {
        statusProbeInFlightRef.current = false;
        if (disposed) return;
        onStatus(status);
      };
      if (probeResult instanceof Promise) {
        void resolveBoundedResumeStatusProbe(probeResult).then(settle, () => settle(null));
      } else {
        settle(probeResult);
      }
      return true;
    };

    /**
     * Resume now from the last applied seq. Used when the user comes back to
     * the app and when an open stream has gone silent: in both cases an OPEN
     * readyState proves nothing (iOS leaves a suspended socket zombie-open), and
     * waiting for it to fail is what kept a resumed chat stale for half a
     * minute. A refused credential or a removed chat still surfaces through the
     * new stream's own error probe. A reply mid-stream keeps the text it shows.
     */
    const reconnectNow = (): void => {
      // A timer frozen while backgrounded must not postpone a visible user's
      // recovery, and a returning user gets a fresh retry budget.
      reconnectDelayRef.current = INITIAL_RECONNECT_MS;
      consecutiveStreamFailuresRef.current = 0;
      teardown();
      setConnectionStatus("connecting");
      connect(true);
    };

    /**
     * A network change under an open stream (Wi-Fi to cellular, a VPN flap, a
     * dropped proxy path) leaves the EventSource OPEN with no error and no
     * visibility change: the chat simply stops updating until it is reopened.
     * The server sends a keepalive every 10 s, so a visible chat that hears
     * nothing for much longer reconnects the same way a returning user does.
     */
    function checkSilence(): void {
      silenceTimer = null;
      if (disposed || eventSourceRef.current === null) return;
      const silentForMs = Date.now() - lastSignalAt;
      if (document.visibilityState !== "visible" || !shouldRecoverSilentStream({ heartbeatSeen, silentForMs })) {
        if (heartbeatSeen) {
          armSilenceCheck(Math.max(SILENT_STREAM_CHECK_INTERVAL_MS, EVENT_STREAM_SILENT_STALE_MS + 1 - silentForMs));
        }
        return;
      }
      reconnectNow();
    }

    const streamLiveness = (): ChatStreamLiveness => ({
      isOpen: eventSourceRef.current?.readyState === EventSource.OPEN,
      silentForMs: Date.now() - lastSignalAt,
    });
    const stopStreamRegistration = registerChatStream(sessionId, streamLiveness);
    // A short tab flip whose stream kept hearing keepalives keeps it, so a
    // streaming reply keeps growing; any other return resumes at once.
    const stopForegroundWatch = subscribeAppForeground((awayMs) => {
      if (!disposed && shouldResumeOnReturn({ awayMs, ...streamLiveness() })) reconnectNow();
    });
    connect();

    return () => {
      disposed = true;
      clearSilenceCheck();
      stopForegroundWatch();
      stopStreamRegistration();
      statusProbeInFlightRef.current = false;
      consecutiveStreamFailuresRef.current = 0;
      teardown();
      watermark.close();
      if (watermarkRef.current === watermark) watermarkRef.current = null;
    };
  }, [
    streamSessionId,
    accessToken,
    sseUrlBuilder,
    resumeStatusProbe,
    handleEnvelope,
    scheduleReconnect,
    teardown,
    dispatchEnvelope,
  ]);

  const ownValue = useMemo<AgentSessionContextValue>(
    () => ({
      connectionStatus,
      sessionId,
      sessionStatus,
      liveStatusRevision,
      isReplayComplete,
      resumeFailure,
      getLastLiveActivityAt,
      following,
    }),
    [
      connectionStatus,
      sessionId,
      sessionStatus,
      liveStatusRevision,
      isReplayComplete,
      resumeFailure,
      getLastLiveActivityAt,
      following,
    ],
  );
  const leading = !following && shareKey !== null && sessionId !== null;
  useEffect(() => {
    if (leading && shareKey) publishSessionLeader(shareKey, ownerRef.current, ownValue);
  }, [leading, ownValue, shareKey]);
  useEffect(() => {
    if (!leading || !shareKey) return;
    const owner = ownerRef.current;
    return () => withdrawSessionLeader(shareKey, owner);
  }, [leading, shareKey]);
  const value = useMemo<AgentSessionContextValue>(
    () => (following && leader ? { ...leader, following: true } : ownValue),
    [following, leader, ownValue],
  );

  return <AgentSessionContext.Provider value={value}>{children}</AgentSessionContext.Provider>;
}

/** localStorage-stored access token (matches the v1 lookup behaviour). */
function readAccessToken(): string | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEYS.authToken);
    return raw && raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Status of a cheap viewer-guarded read on the session. It must not be the
 * events URL itself: that starts another replay on the server just to learn a
 * status code.
 */
function defaultResumeStatusProbe(sessionId: string, token: string | null): number | null | Promise<number | null> {
  if (typeof window.fetch !== "function") return null;
  const { url, headers } = defaultSessionProbeRequest(sessionId, token);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), STREAM_STATUS_PROBE_TIMEOUT_MS);
  return window
    .fetch(url, { headers, signal: controller.signal })
    .then((response) => response.status)
    .catch(() => null)
    .finally(() => {
      clearTimeout(timeout);
      controller.abort();
    });
}
