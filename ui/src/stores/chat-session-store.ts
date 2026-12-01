/**
 * v2 chat session store — agent envelopes for the current task.
 *
 * Mirrors the v1 chat-store but operates on the v2 envelope union
 * (message / thinking / tool_use / tool_result / file_write / sub_agent /
 * lifecycle / error). Kept separate from `chat-store.ts` so Phase 3 can
 * delete the v1 store without touching v2 consumers.
 *
 * Persistence: in-memory only. The SSE stream's replay (Last-Event-ID +
 * server-side `agent_messages` replay) reconciles on reconnect — we
 * deliberately do NOT mirror state to localStorage to avoid stale
 * envelopes after a deploy.
 *
 * AGENTS.md § Conditional gotchas — empty fallbacks are module-level constants so
 * selectors return stable references and React doesn't re-render.
 * §4 #7 — relative import for `agent-event-dispatch` types (no @/ alias)
 * because bun test's module cache flakes on alias resolution.
 */

import {
  createContext,
  createElement,
  type ReactElement,
  type ReactNode,
  useContext,
  useEffect,
  useState,
} from "react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import {
  AGENT_ACTIVITY_PHASE_TOOL,
  type AgentActivityEvent,
  type AgentEventEnvelope,
  type AgentEventPayload,
  type AgentMessageDeltaEvent,
  type AgentSessionStatus,
} from "../api/agent-session";
import { type InstantReadDeliveryOrigin, instantReadKey } from "../lib/instant-read-boot";
import {
  isLiveTurnId,
  type LiveAgentActivity,
  liveActivityFromEvent,
  sameLiveActivity,
  settleLiveActivity,
} from "../lib/live-agent-activity";

const EMPTY_ENVELOPES: readonly AgentEventEnvelope[] = [];
const EMPTY_FILE_MAP: ReadonlyMap<string, FileWriteEntry> = new Map();
const EMPTY_STREAMING_MESSAGES: ReadonlyMap<string, string> = new Map();
const EMPTY_SENT_REQUESTS: ReadonlyMap<string, SentAgentRequest> = new Map();
const EMPTY_INSTANT_READ_DELIVERIES: ReadonlyMap<string, InstantReadDelivery> = new Map();

export interface InstantReadDelivery {
  envelopeId: string;
  origin: InstantReadDeliveryOrigin;
  dismissed: boolean;
}

/**
 * Lifecycle statuses that mean the agent run has halted — at that point a final
 * artifact (if any) is flushed to disk. `runSettledSeq` is keyed on these so the
 * preview/discovery layer gets one completion-driven refresh even when the final
 * `file_write` envelope was missed, deduped, or arrived during the brief window
 * before the artifact became readable. `awaiting_user` is a mid-run pause, NOT a
 * completion, so it is deliberately excluded.
 */
export const SETTLED_RUN_STATUSES: readonly AgentSessionStatus[] = ["idle", "error", "interrupted"];
const SETTLED_RUN_STATUS_SET = new Set<AgentSessionStatus>(SETTLED_RUN_STATUSES);

/**
 * How many recently-viewed transcripts to keep warm (LRU). Switching between
 * chats in the sidebar is the hot path — caching the last N restores them
 * instantly instead of waiting for a full SSE replay + re-render on every
 * switch. Exported for the eviction test.
 */
export const SESSION_CACHE_LIMIT = 12;

/**
 * How much transcript, in estimated bytes of string data, the warm caches may keep
 * for chats that are not on screen. One 5k-event chat replays about 14 MB of
 * JSON and holds roughly three times that as JS objects, so this keeps two such
 * chats (~100 MB of heap) or a dozen ordinary ones warm — on a phone too, where
 * the web view is killed well before a desktop tab would be. A chat on screen
 * never counts against it and is never dropped. Exported for the eviction test.
 */
export const SESSION_CACHE_BYTE_BUDGET = 32 * 1024 * 1024;

interface SessionCacheEntry {
  envelopes: readonly AgentEventEnvelope[];
  files: ReadonlyMap<string, FileWriteEntry>;
  sentRequests: ReadonlyMap<string, SentAgentRequest>;
  runSettledSeq: number;
}

/**
 * In-memory LRU of recently-viewed transcripts keyed by sessionId. Module-level
 * (NOT reactive state) so reads never trigger renders. The SSE stream still
 * reconnects and reconciles via seq-watermark + id dedup, so a restored
 * transcript is never stale — worst case we re-receive a few tail envelopes the
 * store already deduplicates. NOT persisted to localStorage — same reasoning as
 * the store itself: avoid replaying stale envelopes after a deploy.
 */
const sessionCache = new Map<string, SessionCacheEntry>();

function readSessionCache(sessionId: string): SessionCacheEntry | undefined {
  const entry = sessionCache.get(sessionId);
  if (entry) {
    // Re-insert to bump LRU recency.
    sessionCache.delete(sessionId);
    sessionCache.set(sessionId, entry);
  }
  return entry;
}

function writeSessionCache(sessionId: string, entry: SessionCacheEntry): void {
  sessionCache.delete(sessionId);
  sessionCache.set(sessionId, entry);
  trimSessionCache();
}

/**
 * Drops the oldest transcripts past the count or the byte budget; a session on
 * screen stays. Runs on every write and whenever a page lets go of a chat, since
 * a chat leaving the screen starts counting against the budget then.
 */
function trimSessionCache(): void {
  const onScreen = sessionsOnScreen();
  let bytes = 0;
  for (const [id, cached] of sessionCache) if (!onScreen.has(id)) bytes += envelopeListBytes(cached.envelopes);
  // Oldest first, past the count or the byte budget; a session on screen stays.
  for (const [id, cached] of sessionCache) {
    if (sessionCache.size <= SESSION_CACHE_LIMIT && bytes <= SESSION_CACHE_BYTE_BUDGET) break;
    if (onScreen.has(id)) continue;
    sessionCache.delete(id);
    bytes -= envelopeListBytes(cached.envelopes);
  }
}

/** Sessions a mounted page is showing: the default store's and every held scoped store's. */
function sessionsOnScreen(): ReadonlySet<string> {
  const ids = new Set<string>();
  const defaultSession = defaultChatSessionStore.getState().sessionId;
  if (defaultSession) ids.add(defaultSession);
  for (const entry of scopedStores.values()) {
    const sessionId = entry.holders > 0 ? entry.store.getState().sessionId : null;
    if (sessionId) ids.add(sessionId);
  }
  return ids;
}

/**
 * Estimated size of one envelope's data: its strings as the engine stores them
 * (one byte per character, two once any character is past Latin-1, as in
 * Cyrillic, CJK or emoji text) plus a little per key and value — about its JSON
 * length for English text. Walked once per envelope and memoized, so budget
 * checks never serialize anything. Exported for its test.
 */
export function estimateEnvelopeBytes(envelope: AgentEventEnvelope): number {
  let bytes = envelopeBytes.get(envelope);
  if (bytes === undefined) {
    bytes = estimateValueBytes(envelope);
    envelopeBytes.set(envelope, bytes);
  }
  return bytes;
}
const envelopeBytes = new WeakMap<AgentEventEnvelope, number>();
const WIDE_CHARACTER = /[\u0100-\uffff]/;

function estimateValueBytes(value: unknown): number {
  if (typeof value === "string") return value.length * (WIDE_CHARACTER.test(value) ? 2 : 1) + 2;
  if (typeof value !== "object" || value === null) return 8;
  let bytes = 2;
  if (Array.isArray(value)) {
    for (const item of value) bytes += estimateValueBytes(item) + 1;
    return bytes;
  }
  for (const key in value) bytes += key.length + 4 + estimateValueBytes((value as Record<string, unknown>)[key]);
  return bytes;
}

/** Total estimated bytes of a transcript, remembered per array: an append adds only its batch. */
function envelopeListBytes(envelopes: readonly AgentEventEnvelope[]): number {
  let bytes = envelopeListTotals.get(envelopes);
  if (bytes === undefined) {
    bytes = 0;
    for (const envelope of envelopes) bytes += estimateEnvelopeBytes(envelope);
    envelopeListTotals.set(envelopes, bytes);
  }
  return bytes;
}
const envelopeListTotals = new WeakMap<readonly AgentEventEnvelope[], number>();

export interface FileWriteEntry {
  path: string;
  size: number;
  mimeType: string;
  deletedAt: string | null;
  /** Last seq this file was touched at — used to ignore stale events. */
  seq: number;
}

export interface SentAgentRequest {
  /** Logical request key retained for safe explicit retry. */
  idempotencyKey: string;
  /** User-send clock, including queue wait before the first provider event. */
  sentAtMs: number;
}

export interface ChatSessionState {
  /** Active chat session id. Null when no task is selected. */
  sessionId: string | null;
  /**
   * Envelopes ordered by seq ascending.
   *
   * This store deliberately owns NO status slice. The one visible agent status
   * is resolved by `resolveAgentSessionDisplayState` and handed down as a prop,
   * so the header badge and the transcript can never disagree (issue #2007).
   */
  envelopes: readonly AgentEventEnvelope[];
  /** Latest known state per file (deleted files keep an entry with deletedAt set). */
  files: ReadonlyMap<string, FileWriteEntry>;
  /** Transient assistant text keyed by provider-native message id. */
  streamingMessages: ReadonlyMap<string, string>;
  /** What the agent is doing before its first durable row lands; live-only, never cached. */
  liveActivity: LiveAgentActivity | null;
  /** Caller-owned retry metadata keyed by persisted user-message id. */
  sentRequests: ReadonlyMap<string, SentAgentRequest>;
  /** Ephemeral delivery provenance keyed by exact session + turn. Never cached across visits. */
  instantReadDeliveries: ReadonlyMap<string, InstantReadDelivery>;
  /**
   * Highest seq at which the run settled (idle/error/interrupted), or 0 if it
   * never has. Monotonic — advances each time a run halts. Consumed as the
   * completion-driven refresh trigger for artifact discovery + preview.
   */
  runSettledSeq: number;

  // ── Actions ──────────────────────────────────────────────────────────
  setSessionId: (sessionId: string | null) => void;
  appendEnvelope: (envelope: AgentEventEnvelope) => void;
  appendEnvelopes: (envelopes: readonly AgentEventEnvelope[]) => void;
  appendMessageDelta: (event: AgentMessageDeltaEvent) => void;
  clearMessageDeltas: (sessionId: string) => void;
  /** `receivedAtMs` is when this page got the event; injectable for tests. */
  setLiveActivity: (event: AgentActivityEvent, receivedAtMs?: number) => void;
  rememberSentRequest: (messageId: string, request: SentAgentRequest) => void;
  recordInstantReadDelivery: (envelope: AgentEventEnvelope, origin: InstantReadDeliveryOrigin) => void;
  replaceSessionEnvelopes: (sessionId: string, envelopes: readonly AgentEventEnvelope[]) => void;
  reset: () => void;
}

function dismissLatestLiveInstantRead(state: ChatSessionState): ReadonlyMap<string, InstantReadDelivery> {
  for (let index = state.envelopes.length - 1; index >= 0; index -= 1) {
    const envelope = state.envelopes[index];
    if (!envelope || envelope.content.type !== "boot_note") continue;
    const key = instantReadKey(envelope.sessionId, envelope.content.turnId);
    const delivery = state.instantReadDeliveries.get(key);
    if (!delivery || delivery.origin !== "live" || delivery.dismissed) continue;
    const next = new Map(state.instantReadDeliveries);
    next.set(key, { ...delivery, dismissed: true });
    return next;
  }
  return state.instantReadDeliveries;
}

function createChatSessionStore(): StoreApi<ChatSessionState> {
  return createStore<ChatSessionState>()((set) => ({
    sessionId: null,
    envelopes: EMPTY_ENVELOPES,
    files: EMPTY_FILE_MAP,
    streamingMessages: EMPTY_STREAMING_MESSAGES,
    liveActivity: null,
    sentRequests: EMPTY_SENT_REQUESTS,
    instantReadDeliveries: EMPTY_INSTANT_READ_DELIVERIES,
    runSettledSeq: 0,

    setSessionId(sessionId) {
      set((state) => {
        if (state.sessionId === sessionId) return state;
        if (sessionId === null)
          return {
            sessionId: null,
            envelopes: EMPTY_ENVELOPES,
            files: EMPTY_FILE_MAP,
            streamingMessages: EMPTY_STREAMING_MESSAGES,
            liveActivity: null,
            sentRequests: EMPTY_SENT_REQUESTS,
            instantReadDeliveries: EMPTY_INSTANT_READ_DELIVERIES,
            runSettledSeq: 0,
          };
        const cached = readSessionCache(sessionId);
        if (cached)
          return {
            sessionId,
            envelopes: cached.envelopes,
            files: cached.files,
            streamingMessages: EMPTY_STREAMING_MESSAGES,
            liveActivity: null,
            sentRequests: cached.sentRequests,
            instantReadDeliveries: EMPTY_INSTANT_READ_DELIVERIES,
            runSettledSeq: cached.runSettledSeq,
          };
        return {
          sessionId,
          envelopes: EMPTY_ENVELOPES,
          files: EMPTY_FILE_MAP,
          streamingMessages: EMPTY_STREAMING_MESSAGES,
          liveActivity: null,
          sentRequests: EMPTY_SENT_REQUESTS,
          instantReadDeliveries: EMPTY_INSTANT_READ_DELIVERIES,
          runSettledSeq: 0,
        };
      });
    },

    appendEnvelope(envelope) {
      set((state) => writeThrough(state, applyEnvelope(state, envelope)));
    },

    appendEnvelopes(envelopes) {
      set((state) => writeThrough(state, applyEnvelopes(state, envelopes)));
    },

    appendMessageDelta(event) {
      set((state) => {
        if (state.sessionId !== event.sessionId || event.textDelta.length === 0) return state;
        const streamingMessages = new Map(state.streamingMessages);
        streamingMessages.set(event.messageId, `${streamingMessages.get(event.messageId) ?? ""}${event.textDelta}`);
        const instantReadDeliveries = dismissLatestLiveInstantRead(state);
        return instantReadDeliveries === state.instantReadDeliveries
          ? { streamingMessages }
          : { streamingMessages, instantReadDeliveries };
      });
    },

    clearMessageDeltas(sessionId) {
      set((state) => {
        // The live phase stays: the broker never repeats a phase within one response, so a
        // reconnect that cleared it would leave "Getting started" until the next change. The
        // durable rows the reconnect replays clear it whenever the turn moved on.
        if (state.sessionId !== sessionId || state.streamingMessages.size === 0) return state;
        return { streamingMessages: EMPTY_STREAMING_MESSAGES };
      });
    },

    setLiveActivity(event, receivedAtMs = Date.now()) {
      set((state) => {
        // A late phase from an earlier turn (its broker tee can trail the reply) never paints this one.
        if (state.sessionId !== event.sessionId || !isLiveTurnId(state.envelopes, event.turnId)) return state;
        const liveActivity = liveActivityFromEvent(event, receivedAtMs);
        // Every tool event is a fresh start, even of the same tool: its receive time must move with it,
        // or the grace window would run from the earlier start.
        if (liveActivity.phase === AGENT_ACTIVITY_PHASE_TOOL) return { liveActivity };
        return sameLiveActivity(liveActivity, state.liveActivity) ? state : { liveActivity };
      });
    },

    rememberSentRequest(messageId, request) {
      set((state) => {
        if (state.sentRequests.get(messageId) === request) return state;
        const sentRequests = new Map(state.sentRequests);
        sentRequests.set(messageId, request);
        if (state.sessionId) {
          writeSessionCache(state.sessionId, {
            envelopes: state.envelopes,
            files: state.files,
            sentRequests,
            runSettledSeq: state.runSettledSeq,
          });
        }
        return { sentRequests };
      });
    },

    recordInstantReadDelivery(envelope, origin) {
      set((state) => {
        if (state.sessionId !== envelope.sessionId || envelope.content.type !== "boot_note") return state;
        const key = instantReadKey(envelope.sessionId, envelope.content.turnId);
        const existing = state.instantReadDeliveries.get(key);
        // A second hearing of the same turn (a reconnect's or another
        // subscriber's replay) never turns a live card back into history, and
        // never brings back a card the streamed reply already dismissed.
        if (existing && (origin === "replay" || existing.envelopeId === envelope.id)) return state;
        const instantReadDeliveries = new Map(state.instantReadDeliveries);
        instantReadDeliveries.set(key, {
          envelopeId: envelope.id,
          origin,
          dismissed: false,
        });
        return { instantReadDeliveries };
      });
    },

    replaceSessionEnvelopes(sessionId, envelopes) {
      set((state) => {
        if (state.sessionId !== sessionId) return state;
        const { files, runSettledSeq } = deriveEnvelopeState(envelopes);
        writeSessionCache(sessionId, { envelopes, files, sentRequests: state.sentRequests, runSettledSeq });
        return {
          sessionId,
          envelopes,
          files,
          streamingMessages: EMPTY_STREAMING_MESSAGES,
          liveActivity: null,
          sentRequests: state.sentRequests,
          instantReadDeliveries: EMPTY_INSTANT_READ_DELIVERIES,
          runSettledSeq,
        };
      });
    },

    reset() {
      sessionCache.clear();
      set({
        sessionId: null,
        envelopes: EMPTY_ENVELOPES,
        files: EMPTY_FILE_MAP,
        streamingMessages: EMPTY_STREAMING_MESSAGES,
        liveActivity: null,
        sentRequests: EMPTY_SENT_REQUESTS,
        instantReadDeliveries: EMPTY_INSTANT_READ_DELIVERIES,
        runSettledSeq: 0,
      });
    },
  }));
}

/**
 * One store per chat on screen, so two different chats side by side each keep
 * their own session, envelopes, and streamed text. A chat and its view tab
 * share the chat's store (same scope key: the task id), so a view tab reads the
 * chat's live state instead of keeping a second copy.
 *
 * Code outside any `ChatSessionScope` (tests, surfaces that never show a chat)
 * reads the default store, which is also what the static `getState` /
 * `setState` / `subscribe` on `useChatSessionStore` address.
 */
const defaultChatSessionStore = createChatSessionStore();
const ChatSessionStoreContext = createContext<StoreApi<ChatSessionState>>(defaultChatSessionStore);

interface ScopedStoreEntry {
  store: StoreApi<ChatSessionState>;
  holders: number;
}
/** Scoped stores by key. Released ones stay (LRU-bounded) so a kept-alive hidden page finds its store again. */
const scopedStores = new Map<string, ScopedStoreEntry>();

/**
 * The entry for `scopeKey`, most recently used last so eviction drops the
 * longest-unused released chat. `store` is the instance a mounted page already
 * renders against: a kept-alive page whose entry was evicted while it was hidden
 * puts its own store back, so it and any new page of the chat share one store.
 */
function scopedStoreEntry(scopeKey: string, store?: StoreApi<ChatSessionState>): ScopedStoreEntry {
  let entry = scopedStores.get(scopeKey);
  // A page still holding another instance keeps it: replacing a held store would split live pages.
  if (entry && store && entry.store !== store && entry.holders === 0) entry = undefined;
  if (entry) scopedStores.delete(scopeKey);
  else entry = { store: store ?? createChatSessionStore(), holders: 0 };
  scopedStores.set(scopeKey, entry);
  // The entry being acquired is not held yet: it must not evict itself, however big its transcript.
  evictReleasedScopes(entry);
  return entry;
}

/** Released stores past the count or the byte budget go, least recently used first; held ones (and `keep`) never. */
function evictReleasedScopes(keep?: ScopedStoreEntry): void {
  let released = 0;
  let bytes = 0;
  for (const entry of scopedStores.values()) {
    if (entry.holders > 0 || entry === keep) continue;
    released += 1;
    bytes += envelopeListBytes(entry.store.getState().envelopes);
  }
  for (const [key, entry] of scopedStores) {
    if (released <= SESSION_CACHE_LIMIT && bytes <= SESSION_CACHE_BYTE_BUDGET) return;
    if (entry.holders > 0 || entry === keep) continue;
    scopedStores.delete(key);
    released -= 1;
    bytes -= envelopeListBytes(entry.store.getState().envelopes);
  }
}

/** The store a scope key's pages share; null when no page of it has mounted. */
export function scopedChatSessionStore(scopeKey: string): StoreApi<ChatSessionState> | null {
  return scopedStores.get(scopeKey)?.store ?? null;
}

/** Every page of `scopeKey` (a task id) below this reads and writes that chat's own store. */
export function ChatSessionScope({
  scopeKey,
  children,
}: {
  scopeKey: string | undefined;
  children: ReactNode;
}): ReactElement {
  // The page keeps the store it first rendered against for as long as its key
  // holds; the hold re-registers that same instance when the page is shown again.
  const [owned, setOwned] = useState(() =>
    scopeKey ? { key: scopeKey, store: scopedStoreEntry(scopeKey).store } : null,
  );
  const current =
    scopeKey && owned?.key !== scopeKey ? { key: scopeKey, store: scopedStoreEntry(scopeKey).store } : owned;
  if (current !== owned) setOwned(current);
  const store = scopeKey && current ? current.store : defaultChatSessionStore;
  useEffect(() => {
    if (!scopeKey) return;
    const entry = scopedStoreEntry(scopeKey, store);
    // Another page of this chat already holds a different instance: join it.
    if (entry.store !== store) {
      setOwned({ key: scopeKey, store: entry.store });
      return;
    }
    entry.holders += 1;
    return () => {
      entry.holders -= 1;
      if (entry.holders > 0) return;
      evictReleasedScopes();
      trimSessionCache();
    };
  }, [scopeKey, store]);
  return createElement(ChatSessionStoreContext.Provider, { value: store }, children);
}

/** The chat session store of the nearest scope, for imperative reads inside callbacks. */
export function useChatSessionStoreApi(): StoreApi<ChatSessionState> {
  return useContext(ChatSessionStoreContext);
}

function useScopedChatSessionStore<T>(selector: (state: ChatSessionState) => T): T {
  return useStore(useContext(ChatSessionStoreContext), selector);
}

export const useChatSessionStore: typeof useScopedChatSessionStore & StoreApi<ChatSessionState> = Object.assign(
  useScopedChatSessionStore,
  {
    getState: defaultChatSessionStore.getState,
    getInitialState: defaultChatSessionStore.getInitialState,
    setState: defaultChatSessionStore.setState,
    subscribe: defaultChatSessionStore.subscribe,
  },
);

/** Access loss for one chat: forget its scoped store and every restorable transcript. */
export function resetChatSessionStores(scopeKey?: string): void {
  defaultChatSessionStore.getState().reset();
  if (scopeKey) scopedStores.get(scopeKey)?.store.getState().reset();
  else for (const entry of scopedStores.values()) entry.store.getState().reset();
}

/**
 * Mirror a freshly-applied transcript into the LRU cache so switching away and
 * back restores it without a replay. `applyEnvelopes` returns the prior state
 * by reference when nothing changed — skip the write in that case.
 */
function writeThrough(prev: ChatSessionState, next: Partial<ChatSessionState>): Partial<ChatSessionState> {
  if (next !== prev && prev.sessionId && next.envelopes) {
    writeSessionCache(prev.sessionId, {
      envelopes: next.envelopes,
      files: next.files ?? EMPTY_FILE_MAP,
      sentRequests: next.sentRequests ?? prev.sentRequests,
      runSettledSeq: next.runSettledSeq ?? 0,
    });
  }
  return next;
}

if (import.meta.env.DEV && typeof window !== "undefined") {
  (window as unknown as { __chatStore: typeof useChatSessionStore }).__chatStore = useChatSessionStore;
}

function applyEnvelope(state: ChatSessionState, envelope: AgentEventEnvelope): Partial<ChatSessionState> {
  return applyEnvelopes(state, [envelope]);
}

interface EnvelopeIndex {
  byId: Map<string, AgentEventEnvelope>;
  idBySeq: Map<number, string>;
}

/**
 * The id and seq lookups of a transcript array, kept so a streamed event costs
 * its batch instead of a pass over the whole history. An apply takes the index
 * off the array it read and hands it, updated, to the array it produced; any
 * other holder of the old array finds none and rebuilds it.
 */
const envelopeIndexes = new WeakMap<readonly AgentEventEnvelope[], EnvelopeIndex>();

function takeEnvelopeIndex(envelopes: readonly AgentEventEnvelope[]): EnvelopeIndex {
  const cached = envelopeIndexes.get(envelopes);
  if (cached) {
    envelopeIndexes.delete(envelopes);
    return cached;
  }
  const byId = new Map<string, AgentEventEnvelope>();
  const idBySeq = new Map<number, string>();
  for (const envelope of envelopes) {
    byId.set(envelope.id, envelope);
    idBySeq.set(envelope.seq, envelope.id);
  }
  return { byId, idBySeq };
}

function applyEnvelopes(state: ChatSessionState, incoming: readonly AgentEventEnvelope[]): Partial<ChatSessionState> {
  if (incoming.length === 0) return state;

  const index = takeEnvelopeIndex(state.envelopes);
  const { byId, idBySeq } = index;

  // Fast path detection: the common case under streaming is a batch of brand-new
  // tail envelopes (seq strictly increasing past the current tail). When that
  // holds — no id replaced, no seq collision skipped, same session — we can
  // `concat` instead of rebuilding + full-sorting the whole envelope array each
  // SSE frame. Any deviation (out-of-order, replacement, dup) drops back to the
  // correctness-preserving full reconcile below.
  const tailSeq = state.envelopes.length > 0 ? (state.envelopes[state.envelopes.length - 1]?.seq ?? null) : null;
  let appendOnly = true;
  let lastAcceptedSeq = tailSeq;

  const accepted: AgentEventEnvelope[] = [];
  let changed = false;
  for (const envelope of incoming) {
    if (envelope.sessionId !== state.sessionId) {
      appendOnly = false;
      continue;
    }

    const existingById = byId.get(envelope.id);
    if (existingById?.seq === envelope.seq) {
      appendOnly = false;
      continue;
    }

    const existingIdForSeq = idBySeq.get(envelope.seq);
    if (existingIdForSeq !== undefined && existingIdForSeq !== envelope.id) {
      appendOnly = false;
      continue;
    }

    // Replacement of an existing id (e.g. local pending message → persisted)
    // means the array order may shift — never the append-only case.
    if (existingById !== undefined) {
      appendOnly = false;
      idBySeq.delete(existingById.seq);
    } else if (lastAcceptedSeq !== null && envelope.seq <= lastAcceptedSeq) {
      // Not strictly past the running tail → not a clean append.
      appendOnly = false;
    }

    byId.set(envelope.id, envelope);
    idBySeq.set(envelope.seq, envelope.id);
    accepted.push(envelope);
    lastAcceptedSeq = envelope.seq;
    changed = true;
  }

  if (!changed) {
    // Nothing was written to the index, so it still describes this array.
    envelopeIndexes.set(state.envelopes, index);
    return state;
  }
  // Only envelopes this store had not applied yet settle streamed text: a
  // replayed old `idle` (a reconnect, or a second subscriber catching up)
  // must not wipe the reply that is streaming right now.
  const streamingMessages = settleStreamingMessages(state.streamingMessages, accepted);
  const liveActivity = settleLiveActivity(state.liveActivity, accepted);

  if (appendOnly) {
    // accepted is already strictly seq-increasing relative to the existing tail,
    // and internally increasing (each envelope.seq > lastAcceptedSeq), so a plain
    // concat keeps the seq-ascending invariant — no full re-sort needed.
    const envelopes = state.envelopes.concat(accepted);
    let bytes = envelopeListBytes(state.envelopes);
    for (const envelope of accepted) bytes += estimateEnvelopeBytes(envelope);
    envelopeListTotals.set(envelopes, bytes);
    envelopeIndexes.set(envelopes, index);
    const derived = appendEnvelopeState(state, accepted);
    return { envelopes, files: derived.files, streamingMessages, liveActivity, runSettledSeq: derived.runSettledSeq };
  }

  const envelopes = Array.from(byId.values()).sort((a, b) => a.seq - b.seq);
  envelopeIndexes.set(envelopes, index);
  const derived = deriveEnvelopeState(envelopes);
  return { envelopes, files: derived.files, streamingMessages, liveActivity, runSettledSeq: derived.runSettledSeq };
}

function settleStreamingMessages(
  current: ReadonlyMap<string, string>,
  accepted: readonly AgentEventEnvelope[],
): ReadonlyMap<string, string> {
  let streamingMessages = current;
  for (const envelope of accepted) {
    const payload = envelope.content;
    if (payload.type === "message" && payload.messageId && streamingMessages.has(payload.messageId)) {
      if (streamingMessages === current) streamingMessages = new Map(streamingMessages);
      (streamingMessages as Map<string, string>).delete(payload.messageId);
    } else if (
      (payload.type === "lifecycle" && SETTLED_RUN_STATUS_SET.has(payload.status)) ||
      payload.type === "error"
    ) {
      streamingMessages = EMPTY_STREAMING_MESSAGES;
    }
  }
  return streamingMessages;
}

/**
 * `deriveEnvelopeState` of a clean tail append, from the state's own derived
 * values: every appended seq is past the history, so each file write and
 * settled run in the batch wins. Unchanged files keep their map, so file
 * consumers do not re-render on every streamed event.
 */
function appendEnvelopeState(
  state: ChatSessionState,
  accepted: readonly AgentEventEnvelope[],
): Pick<ChatSessionState, "files" | "runSettledSeq"> {
  let runSettledSeq = state.runSettledSeq;
  let files = state.files;
  for (const envelope of accepted) {
    const payload: AgentEventPayload = envelope.content;
    if (payload.type === "lifecycle") {
      if (SETTLED_RUN_STATUS_SET.has(payload.status) && envelope.seq > runSettledSeq) runSettledSeq = envelope.seq;
    } else if (payload.type === "file_write") {
      if (files === state.files) files = new Map(files);
      (files as Map<string, FileWriteEntry>).set(payload.path, {
        path: payload.path,
        size: payload.size,
        mimeType: payload.mimeType,
        deletedAt: payload.deletedAt ?? null,
        seq: envelope.seq,
      });
    }
  }
  return { files, runSettledSeq };
}

function deriveEnvelopeState(
  envelopes: readonly AgentEventEnvelope[],
): Pick<ChatSessionState, "files" | "runSettledSeq"> {
  let runSettledSeq = 0;
  const files = new Map<string, FileWriteEntry>();

  for (const envelope of envelopes) {
    const payload: AgentEventPayload = envelope.content;
    if (payload.type === "lifecycle") {
      if (SETTLED_RUN_STATUS_SET.has(payload.status) && envelope.seq > runSettledSeq) {
        runSettledSeq = envelope.seq;
      }
    } else if (payload.type === "file_write") {
      const prior = files.get(payload.path);
      if (!prior || envelope.seq > prior.seq) {
        files.set(payload.path, {
          path: payload.path,
          size: payload.size,
          mimeType: payload.mimeType,
          deletedAt: payload.deletedAt ?? null,
          seq: envelope.seq,
        });
      }
    }
  }

  return { files, runSettledSeq };
}

// ── Selectors (memo-friendly) ─────────────────────────────────────────

export const selectEnvelopes = (s: ChatSessionState): readonly AgentEventEnvelope[] => s.envelopes;
export const selectFiles = (s: ChatSessionState): ReadonlyMap<string, FileWriteEntry> => s.files;
export const selectStreamingMessages = (s: ChatSessionState): ReadonlyMap<string, string> => s.streamingMessages;
export const selectLiveActivity = (s: ChatSessionState): LiveAgentActivity | null => s.liveActivity;
export const selectSentRequests = (s: ChatSessionState): ReadonlyMap<string, SentAgentRequest> => s.sentRequests;
export const selectInstantReadDeliveries = (s: ChatSessionState): ReadonlyMap<string, InstantReadDelivery> =>
  s.instantReadDeliveries;
export const selectRunSettledSeq = (s: ChatSessionState): number => s.runSettledSeq;
export const selectLatestFileWriteSeq = (s: ChatSessionState): number => {
  let latest = 0;
  for (const file of s.files.values()) {
    if (file.seq > latest) latest = file.seq;
  }
  return latest;
};
export const selectLatestIndexHtml = (s: ChatSessionState): FileWriteEntry | undefined => s.files.get("index.html");
