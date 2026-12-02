import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { create } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { AgentEventEnvelope } from "../api/agent-session";
import { ApiError } from "../api/client";
import {
  type FetchTaskConversationOptions,
  fetchTaskConversation,
  type TaskConversationAuthor,
  type TaskConversationItem,
  type TaskConversationPage,
} from "../api/task-conversation";
import type { ChatMessageCheckpoint } from "../lib/chat-message-checkpoints";
import { isProjectChatDeliveryInput } from "../lib/project-chats";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";
import { resetChatSessionStores } from "./chat-session-store";
import { createTaskConversationRetention } from "./task-conversation-retention";

export type TaskConversationLoadState =
  | "idle"
  | "initial_loading"
  | "refreshing"
  | "ready"
  | "transient_error"
  | "access_denied";

export interface TaskConversationAccess {
  /** Non-secret authenticated viewer/team identity. */
  principalKey: string;
  /** Monotonic auth generation; changes on login/logout/account/team transitions. */
  generation: number;
}

export interface TaskConversationTaskState {
  principalKey: string;
  accessGeneration: number;
  items: readonly TaskConversationItem[];
  nextCursor: string | null;
  hasMore: boolean;
  loadState: TaskConversationLoadState;
  error: string | null;
  pageLoading: boolean;
  pageError: string | null;
  accessDenied: boolean;
  /** Identifies this task cache incarnation across clear/reload cycles. */
  stateGeneration: number;
  latestRequestGeneration: number;
  pageRequestGeneration: number;
  recoveryRequestGeneration: number;
  adoptionGeneration: number;
  activeSessionId: string | null;
  activeEpochIndex: number | null;
  scrollTop: number;
  followsTail: boolean;
}

export function conversationItemsWithoutActivePreviewReplay(
  items: readonly TaskConversationItem[],
  activeReplayEnvelopeIds: ReadonlySet<string>,
  hasActiveWorkPreview: boolean,
): readonly TaskConversationItem[] {
  if (!hasActiveWorkPreview || activeReplayEnvelopeIds.size === 0) return items;
  // A live session can adopt a provisional epoch before durable history arrives.
  // Its replay may replace only its own envelopes, never every row in that epoch.
  // Receipt data stays on the unfiltered task state as internal metadata; the
  // visible timeline still yields this message to the live replay exactly once.
  return items.filter((item) => !activeReplayEnvelopeIds.has(item.id));
}

interface OptimisticMessageInput {
  id: string;
  sessionId: string;
  /** The server's seq once it is known; a stand-in drawn before the reply goes after the newest row. */
  seq?: number;
  text: string;
  createdAt: string;
  author: TaskConversationAuthor;
}

interface ScrollStateInput {
  scrollTop: number;
  followsTail: boolean;
}

export interface TaskConversationState {
  tasks: Readonly<Record<string, TaskConversationTaskState>>;
  activateTask: (taskId: string, access: TaskConversationAccess) => void;
  loadLatest: (taskId: string, access: TaskConversationAccess) => Promise<void>;
  loadEarlier: (taskId: string, access: TaskConversationAccess) => Promise<void>;
  denyTaskAccess: (taskId: string, access: TaskConversationAccess, expectedStateGeneration?: number) => boolean;
  adoptSession: (
    taskId: string,
    access: TaskConversationAccess,
    sessionId: string | null,
    expectedAdoptionGeneration?: number,
  ) => boolean;
  mergeLiveEnvelopes: (
    taskId: string,
    access: TaskConversationAccess,
    envelopes: readonly AgentEventEnvelope[],
  ) => void;
  mergeOptimisticMessage: (taskId: string, access: TaskConversationAccess, input: OptimisticMessageInput) => void;
  /** Drops a message drawn before its send settled: a failed send, or a stand-in its real id replaces. */
  discardOptimisticMessage: (taskId: string, access: TaskConversationAccess, messageId: string) => void;
  replaceActiveEpoch: (
    taskId: string,
    access: TaskConversationAccess,
    sessionId: string,
    envelopes: readonly AgentEventEnvelope[],
  ) => void;
  setScrollState: (taskId: string, access: TaskConversationAccess, scroll: ScrollStateInput) => void;
  /**
   * Holds a task's conversation in memory until the returned release runs. An
   * unheld task stays only while it is among the most recently used.
   */
  retainTask: (taskId: string) => () => void;
  clearTask: (taskId: string) => void;
  resetAll: () => void;
}

interface TaskConversationStoreDeps {
  fetchPage: (taskId: string, options: FetchTaskConversationOptions) => Promise<TaskConversationPage>;
  onAccessLost?: (taskId: string) => void;
  /** How many released conversations stay loaded for instant back-navigation. */
  recentReleasedLimit?: number;
}

interface ConversationRequest {
  taskId: string;
  stateGeneration: number;
  controller: AbortController;
  promise: Promise<void>;
}

const ACCESS_LOSS_STATUSES = new Set([401, 403, 404]);
const DEFAULT_DEPS: TaskConversationStoreDeps = {
  fetchPage: fetchTaskConversation,
};

export function createTaskConversationStore(
  overrides: Partial<TaskConversationStoreDeps> = {},
): StoreApi<TaskConversationState> {
  const deps = { ...DEFAULT_DEPS, ...overrides };
  const latestRequests = new Map<string, ConversationRequest>();
  const pageRequests = new Map<string, ConversationRequest>();
  const retention = createTaskConversationRetention(deps.recentReleasedLimit);
  let nextRequestGeneration = 1;
  let nextStateGeneration = 1;

  // Drops every unheld conversation past the recent limit in one commit. A
  // response still in flight for a dropped task finds no task and is ignored;
  // opening it again starts a fresh incarnation.
  const evictReleased = (store: Pick<StoreApi<TaskConversationState>, "getState" | "setState">) => {
    const evicted = retention.evictable(Object.keys(store.getState().tasks));
    if (evicted.length === 0) return;
    for (const taskId of evicted) {
      cancelTaskRequests(latestRequests, taskId);
      cancelTaskRequests(pageRequests, taskId);
      retention.forget(taskId);
    }
    store.setState((state) => {
      const tasks = { ...state.tasks };
      for (const taskId of evicted) delete tasks[taskId];
      return { tasks };
    });
  };

  return createStore<TaskConversationState>()((set, get) => ({
    tasks: {},

    activateTask(taskId, access) {
      retention.touch(taskId);
      const existing = get().tasks[taskId];
      if (existing && !matchesAccess(existing, access)) {
        cancelTaskRequests(latestRequests, taskId);
        cancelTaskRequests(pageRequests, taskId);
      }
      set((state) => {
        const current = state.tasks[taskId];
        if (matchesAccess(current, access)) return state;
        return {
          tasks: {
            ...state.tasks,
            [taskId]: emptyTaskState(access, nextStateGeneration++),
          },
        };
      });
      evictReleased({ getState: get, setState: set });
    },

    async loadLatest(taskId, access) {
      get().activateTask(taskId, access);
      const key = requestKey(taskId, access);
      const existingRequest = latestRequests.get(key);
      if (existingRequest) return existingRequest.promise;

      const current = get().tasks[taskId];
      if (!matchesAccess(current, access)) return;
      const stateGeneration = current.stateGeneration;
      const requestGeneration = nextRequestGeneration++;
      const pageRequestGenerationAtStart = current.pageRequestGeneration;
      const pageLaneWasActiveAtStart = current.pageLoading;
      const recoveringAccess = current.accessDenied;
      setTask(set, taskId, access, (task) => ({
        ...task,
        latestRequestGeneration: requestGeneration,
        recoveryRequestGeneration: recoveringAccess ? requestGeneration : 0,
        // A loaded chat that is still empty (its first turn may be streaming)
        // refreshes; going back to `initial_loading` revoked every page's
        // session for the length of the refetch.
        loadState: task.items.length === 0 && task.loadState !== "ready" ? "initial_loading" : "refreshing",
        error: null,
      }));

      const controller = new AbortController();
      const request: ConversationRequest = {
        taskId,
        stateGeneration,
        controller,
        promise: Promise.resolve(),
      };
      latestRequests.set(key, request);
      request.promise = (async () => {
        try {
          const page = await deps.fetchPage(taskId, { signal: controller.signal });
          setTask(set, taskId, access, (task) => {
            if (
              task.stateGeneration !== stateGeneration ||
              task.latestRequestGeneration !== requestGeneration ||
              (task.accessDenied && task.recoveryRequestGeneration !== requestGeneration)
            ) {
              return task;
            }
            const items = task.accessDenied
              ? sortAndMergeItems([], page.items)
              : sortAndMergeItems(task.items, page.items);
            const activeEpochIndex = resolveActiveEpoch(task.activeSessionId, task.activeEpochIndex, items);
            const paginationLaneAdvanced =
              pageLaneWasActiveAtStart || task.pageRequestGeneration !== pageRequestGenerationAtStart;
            return {
              ...task,
              items,
              nextCursor: paginationLaneAdvanced ? task.nextCursor : page.nextCursor,
              hasMore: paginationLaneAdvanced ? task.hasMore : page.hasMore,
              loadState: "ready",
              error: null,
              accessDenied: false,
              recoveryRequestGeneration: 0,
              activeEpochIndex,
            };
          });
        } catch (error) {
          if (isTaskConversationAccessLoss(error)) {
            get().denyTaskAccess(taskId, access, stateGeneration);
            return;
          }
          setTask(set, taskId, access, (task) =>
            task.stateGeneration === stateGeneration &&
            task.latestRequestGeneration === requestGeneration &&
            !task.accessDenied
              ? {
                  ...task,
                  loadState: "transient_error",
                  error: errorMessage(error),
                }
              : task,
          );
        } finally {
          if (latestRequests.get(key) === request) latestRequests.delete(key);
        }
      })();
      return request.promise;
    },

    async loadEarlier(taskId, access) {
      const current = get().tasks[taskId];
      if (!matchesAccess(current, access)) {
        await get().loadLatest(taskId, access);
        return;
      }
      if (current.accessDenied || !current.hasMore || !current.nextCursor) return;
      const key = requestKey(taskId, access);
      const existingRequest = pageRequests.get(key);
      if (existingRequest) return existingRequest.promise;

      const cursor = current.nextCursor;
      const stateGeneration = current.stateGeneration;
      const requestGeneration = nextRequestGeneration++;
      setTask(set, taskId, access, (task) => ({
        ...task,
        pageRequestGeneration: requestGeneration,
        pageLoading: true,
        pageError: null,
      }));

      const controller = new AbortController();
      const request: ConversationRequest = {
        taskId,
        stateGeneration,
        controller,
        promise: Promise.resolve(),
      };
      pageRequests.set(key, request);
      request.promise = (async () => {
        try {
          const page = await deps.fetchPage(taskId, { cursor, signal: controller.signal });
          setTask(set, taskId, access, (task) =>
            task.stateGeneration === stateGeneration &&
            task.pageRequestGeneration === requestGeneration &&
            !task.accessDenied
              ? {
                  ...task,
                  items: sortAndMergeItems(page.items, task.items),
                  nextCursor: page.nextCursor,
                  hasMore: page.hasMore,
                  pageLoading: false,
                  pageError: null,
                }
              : task,
          );
        } catch (error) {
          if (isTaskConversationAccessLoss(error)) {
            get().denyTaskAccess(taskId, access, stateGeneration);
            return;
          }
          setTask(set, taskId, access, (task) =>
            task.stateGeneration === stateGeneration &&
            task.pageRequestGeneration === requestGeneration &&
            !task.accessDenied
              ? {
                  ...task,
                  pageLoading: false,
                  pageError: errorMessage(error),
                }
              : task,
          );
        } finally {
          if (pageRequests.get(key) === request) pageRequests.delete(key);
        }
      })();
      return request.promise;
    },

    denyTaskAccess(taskId, access, expectedStateGeneration) {
      let denied = false;
      setTask(set, taskId, access, (task) => {
        if (
          task.accessDenied ||
          (expectedStateGeneration !== undefined && task.stateGeneration !== expectedStateGeneration)
        ) {
          return task;
        }
        denied = true;
        return accessDeniedTaskState(task, nextStateGeneration++);
      });
      if (!denied) return false;
      cancelTaskRequests(latestRequests, taskId);
      cancelTaskRequests(pageRequests, taskId);
      deps.onAccessLost?.(taskId);
      return true;
    },

    adoptSession(taskId, access, sessionId, expectedAdoptionGeneration) {
      let adopted = false;
      setTask(set, taskId, access, (task) => {
        if (task.accessDenied) return task;
        // Agreeing with the active session overwrites nothing, so it is never
        // stale. Every page of a chat (the chat and its view tabs) shares this
        // generation: the page whose discovery lands second would otherwise be
        // refused the very session the first one adopted and keep no session.
        if (task.activeSessionId === sessionId) {
          adopted = true;
          return task;
        }
        if (expectedAdoptionGeneration !== undefined && task.adoptionGeneration !== expectedAdoptionGeneration) {
          return task;
        }
        const knownEpoch = sessionId ? epochForSession(task.items, sessionId) : null;
        const activeEpochIndex =
          sessionId === null
            ? null
            : (knownEpoch ?? Math.max(maxEpochIndex(task.items) + 1, task.activeEpochIndex ?? 1));
        adopted = true;
        return {
          ...task,
          activeSessionId: sessionId,
          activeEpochIndex,
          adoptionGeneration: task.adoptionGeneration + 1,
        };
      });
      return adopted;
    },

    /**
     * Merges a whole SSE frame in ONE store commit.
     *
     * The per-envelope form used to run `sortAndMergeItems` once per envelope,
     * and each of those rebuilt a Map over every durable item and re-sorted the
     * whole transcript. That is quadratic in the transcript length and, worse,
     * it published one state update per envelope — so the rAF batch upstream
     * bought nothing and every envelope re-ran the full render cascade. A
     * follow-up turn starts with turn 1 still in `items`, which is why the
     * second prompt in a chat froze while the first felt fine.
     *
     * Epoch and session resolution stay sequential per envelope, exactly as the
     * single-envelope path did; only the merge and the commit are batched.
     */
    mergeLiveEnvelopes(taskId, access, envelopes) {
      if (envelopes.length === 0) return;
      setTask(set, taskId, access, (task) => {
        if (task.accessDenied) return task;
        let activeSessionId = task.activeSessionId;
        let activeEpochIndex = task.activeEpochIndex;
        const pending: TaskConversationItem[] = [];
        // An id repeated inside one frame must inherit what its earlier copy
        // already resolved, the way the per-envelope path did by merging each
        // envelope into `items` before reading the next one.
        const pendingById = new Map<string, TaskConversationItem>();
        for (const envelope of envelopes) {
          if (activeSessionId !== null && activeSessionId !== envelope.sessionId) continue;
          const epochIndex =
            activeEpochIndex ?? epochForSession(task.items, envelope.sessionId) ?? maxEpochIndex(task.items) + 1;
          const item = projectLiveEnvelope(envelope, epochIndex);
          // A skipped envelope must not claim the session, matching the
          // single-envelope path that returned the task untouched.
          if (!item) continue;
          activeSessionId = envelope.sessionId;
          activeEpochIndex = epochIndex;
          const earlier = pendingById.get(item.id);
          const merged = withDurableMessageMetadata(item, earlier ? [earlier] : task.items);
          pendingById.set(item.id, merged);
          pending.push(merged);
        }
        if (pending.length === 0) return task;
        return {
          ...task,
          activeSessionId,
          activeEpochIndex,
          items: sortAndMergeItems(task.items, pending),
        };
      });
    },

    mergeOptimisticMessage(taskId, access, input) {
      setTask(set, taskId, access, (task) => {
        if (task.accessDenied) return task;
        const epochIndex =
          task.activeSessionId === input.sessionId && task.activeEpochIndex !== null
            ? task.activeEpochIndex
            : (epochForSession(task.items, input.sessionId) ?? maxEpochIndex(task.items) + 1);
        const seq = input.seq ?? maxSeqForEpoch(task.items, epochIndex) + 0.001;
        const item: TaskConversationItem = {
          id: input.id,
          epochIndex,
          seq,
          createdAt: input.createdAt,
          type: "message",
          sourceSessionId: input.sessionId,
          role: "user",
          text: input.text,
          model: null,
          author: input.author,
        };
        return {
          ...task,
          activeSessionId: input.sessionId,
          activeEpochIndex: epochIndex,
          items: sortAndMergeItems(task.items, [item]),
        };
      });
    },

    discardOptimisticMessage(taskId, access, messageId) {
      setTask(set, taskId, access, (task) => {
        if (!task.items.some((item) => item.id === messageId)) return task;
        return { ...task, items: task.items.filter((item) => item.id !== messageId) };
      });
    },

    replaceActiveEpoch(taskId, access, sessionId, envelopes) {
      setTask(set, taskId, access, (task) => {
        if (task.accessDenied || task.activeSessionId !== sessionId || task.activeEpochIndex === null) return task;
        const retained = task.items.filter((item) => item.epochIndex !== task.activeEpochIndex);
        const replacement = envelopes.flatMap((envelope) => {
          const item = projectLiveEnvelope(envelope, task.activeEpochIndex as number);
          return item ? [withDurableMessageMetadata(item, task.items)] : [];
        });
        return { ...task, items: sortAndMergeItems(retained, replacement) };
      });
    },

    setScrollState(taskId, access, scroll) {
      setTask(set, taskId, access, (task) => ({
        ...task,
        scrollTop: Math.max(0, scroll.scrollTop),
        followsTail: scroll.followsTail,
      }));
    },

    retainTask(taskId) {
      retention.retain(taskId);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        retention.release(taskId);
        evictReleased({ getState: get, setState: set });
      };
    },

    clearTask(taskId) {
      retention.forget(taskId);
      cancelTaskRequests(latestRequests, taskId);
      cancelTaskRequests(pageRequests, taskId);
      set((state) => {
        const tasks = { ...state.tasks };
        delete tasks[taskId];
        return { tasks };
      });
    },

    resetAll() {
      cancelAllRequests(latestRequests);
      cancelAllRequests(pageRequests);
      retention.clearRecency();
      set({ tasks: {} });
    },
  }));
}

function emptyTaskState(access: TaskConversationAccess, stateGeneration: number): TaskConversationTaskState {
  return {
    principalKey: access.principalKey,
    accessGeneration: access.generation,
    items: [],
    nextCursor: null,
    hasMore: false,
    loadState: "idle",
    error: null,
    pageLoading: false,
    pageError: null,
    accessDenied: false,
    stateGeneration,
    latestRequestGeneration: 0,
    pageRequestGeneration: 0,
    recoveryRequestGeneration: 0,
    adoptionGeneration: 0,
    activeSessionId: null,
    activeEpochIndex: null,
    scrollTop: 0,
    followsTail: true,
  };
}

function accessDeniedTaskState(task: TaskConversationTaskState, stateGeneration: number): TaskConversationTaskState {
  return {
    ...task,
    items: [],
    nextCursor: null,
    hasMore: false,
    loadState: "access_denied",
    error: "This conversation is unavailable or you no longer have access.",
    pageLoading: false,
    pageError: null,
    accessDenied: true,
    stateGeneration,
    latestRequestGeneration: 0,
    pageRequestGeneration: 0,
    recoveryRequestGeneration: 0,
    activeSessionId: null,
    activeEpochIndex: null,
    scrollTop: 0,
    followsTail: true,
  };
}

function setTask(
  set: StoreApi<TaskConversationState>["setState"],
  taskId: string,
  access: TaskConversationAccess,
  update: (task: TaskConversationTaskState) => TaskConversationTaskState,
): void {
  set((state) => {
    const current = state.tasks[taskId];
    if (!matchesAccess(current, access)) return state;
    const next = update(current);
    if (next === current) return state;
    return { tasks: { ...state.tasks, [taskId]: next } };
  });
}

function matchesAccess(
  task: TaskConversationTaskState | undefined,
  access: TaskConversationAccess,
): task is TaskConversationTaskState {
  return task?.principalKey === access.principalKey && task.accessGeneration === access.generation;
}

function requestKey(taskId: string, access: TaskConversationAccess): string {
  return `${access.generation}:${access.principalKey}:${taskId}`;
}

function cancelTaskRequests(requests: Map<string, ConversationRequest>, taskId: string): void {
  for (const [key, request] of requests) {
    if (request.taskId !== taskId) continue;
    request.controller.abort();
    requests.delete(key);
  }
}

function cancelAllRequests(requests: Map<string, ConversationRequest>): void {
  for (const request of requests.values()) request.controller.abort();
  requests.clear();
}

export function isTaskConversationAccessLoss(error: unknown): boolean {
  return error instanceof ApiError && ACCESS_LOSS_STATUSES.has(error.status);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unable to load conversation";
}

function maxEpochIndex(items: readonly TaskConversationItem[]): number {
  let max = 0;
  for (const item of items) if (item.epochIndex > max) max = item.epochIndex;
  return max;
}

function maxSeqForEpoch(items: readonly TaskConversationItem[], epochIndex: number): number {
  let max = 0;
  for (const item of items) if (item.epochIndex === epochIndex && item.seq > max) max = item.seq;
  return max;
}

function epochForSession(items: readonly TaskConversationItem[], sessionId: string): number | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item && "sourceSessionId" in item && item.sourceSessionId === sessionId) return item.epochIndex;
  }
  return null;
}

function resolveActiveEpoch(
  sessionId: string | null,
  currentEpoch: number | null,
  items: readonly TaskConversationItem[],
): number | null {
  if (!sessionId) return currentEpoch;
  return epochForSession(items, sessionId) ?? currentEpoch ?? maxEpochIndex(items) + 1;
}

function sortAndMergeItems(
  existing: readonly TaskConversationItem[],
  incoming: readonly TaskConversationItem[],
): readonly TaskConversationItem[] {
  if (incoming.length === 0) return existing;
  const byId = new Map<string, TaskConversationItem>();
  for (const item of existing) byId.set(item.id, item);
  for (const item of incoming) byId.set(item.id, item);
  return [...byId.values()].sort(compareItems);
}

/**
 * A live SSE envelope knows nothing about post-turn settlement or execution
 * receipts; both arrive only on the durable transcript. Replaying the exact
 * same message must not erase that server-owned metadata. Receipt reuse is
 * narrower than settlement reuse: both rows must be the same user message in
 * the same session with identical text.
 */
function withDurableMessageMetadata(
  item: TaskConversationItem,
  existing: readonly TaskConversationItem[],
): TaskConversationItem {
  if (item.type !== "message") return item;
  const durable = existing.find((candidate) => candidate.id === item.id);
  if (durable?.type !== "message") return item;
  const settlement = item.settlement ?? durable.settlement;
  const receipt =
    item.role === "user" &&
    durable.role === "user" &&
    item.sourceSessionId === durable.sourceSessionId &&
    item.text === durable.text
      ? (item.receipt ?? durable.receipt)
      : item.receipt;
  return {
    ...item,
    ...(settlement ? { settlement } : {}),
    ...(receipt ? { receipt } : {}),
  };
}

function compareItems(left: TaskConversationItem, right: TaskConversationItem): number {
  if (left.epochIndex !== right.epochIndex) return left.epochIndex - right.epochIndex;
  if (left.seq !== right.seq) return left.seq - right.seq;
  return left.id.localeCompare(right.id);
}

export function projectLiveEnvelope(envelope: AgentEventEnvelope, epochIndex: number): TaskConversationItem | null {
  const base = {
    id: envelope.id,
    epochIndex,
    seq: envelope.seq,
    createdAt: envelope.createdAt,
  };
  const content = envelope.content;
  switch (content.type) {
    case "message":
      // Same rule as the REST serializer: the labeled note is the delivered message.
      if (isProjectChatDeliveryInput(content)) return null;
      return {
        ...base,
        type: "message",
        sourceSessionId: envelope.sessionId,
        role: content.role,
        text: content.text,
        model: content.role === "assistant" ? (content.model ?? null) : null,
        // The live envelope and the reloaded transcript must agree, so the SSE
        // projection copies the same field the REST serializer emits.
        ...(content.route ? { route: content.route } : {}),
        // A note another chat's agent posted keeps its origin label when the
        // live stream replays it over the reloaded transcript.
        ...(content.role === "assistant" && content.agentPost
          ? {
              agentPost: {
                sourceChatId: content.agentPost.sourceTaskId,
                sourceTitle: content.agentPost.sourceTitle,
                requestedByName: content.agentPost.requestedBy?.name ?? null,
              },
            }
          : {}),
        ...(content.role === "assistant" && content.recap ? { recap: content.recap } : {}),
        ...(content.role === "assistant" && content.result ? { result: content.result } : {}),
        ...(content.role === "user" && content.continuation ? { continuation: content.continuation } : {}),
        ...(content.role === "user" && content.author
          ? {
              author:
                "id" in content.author
                  ? { id: content.author.id, name: content.author.name, avatarUrl: content.author.avatarUrl }
                  : { detached: true as const, name: "Former teammate" as const, avatarUrl: null },
            }
          : {}),
      };
    case "lifecycle":
      return {
        ...base,
        type: "lifecycle",
        status: content.status,
        // Provenance, not status: the live envelope and the reloaded transcript
        // must agree, and the REST projection carries this too.
        ...(content.runtimeBackend ? { runtimeBackend: content.runtimeBackend } : {}),
        // The live replay replaces the history row of the same id, so it must carry
        // the provider-auth card fields the REST projection sends, or the card vanishes.
        ...(content.status === "error" && content.errorCode && content.provider && envelope.parentId
          ? {
              providerAuthFailure: {
                errorCode: content.errorCode,
                provider: content.provider,
                ...(content.authSource ? { authSource: content.authSource } : {}),
                ...(content.accountId ? { accountId: content.accountId } : {}),
                sessionId: envelope.sessionId,
                parentId: envelope.parentId,
              },
            }
          : {}),
      };
    case "agent_question":
      return {
        ...base,
        type: "question",
        sourceSessionId: envelope.sessionId,
        questionId: content.questionId,
        header: content.header,
        question: content.question,
        options: content.options.map((option) => ({ ...option, preview: option.preview ?? null })),
        multiSelect: content.multiSelect,
        allowFreeText: content.allowFreeText,
        status: content.status,
        selectedOptionIds: content.selectedOptionIds ?? [],
        freeText: content.freeText ?? null,
      };
    case "agent_answer":
      return {
        ...base,
        type: "answer",
        questionId: content.questionId,
        selectedOptionIds: content.selectedOptionIds,
        selectedOptions: content.selectedOptions.map((option) => ({ ...option, preview: option.preview ?? null })),
        freeText: content.freeText ?? null,
        text: content.text,
      };
    case "file_write":
      return {
        ...base,
        type: "file",
        sourceSessionId: envelope.sessionId,
        path: content.path,
        size: content.size,
        mimeType: content.mimeType,
        deletedAt: content.deletedAt ?? null,
      };
    case "compact_boundary":
      return {
        ...base,
        type: "compact_marker",
        compactedThroughSeq: content.compactedThroughSeq,
        trigger: content.trigger,
      };
    case "model_fallback":
      return {
        ...base,
        type: "model_fallback",
        trigger: content.trigger,
        direction: content.direction,
        originalModel: content.originalModel,
        fallbackModel: content.fallbackModel,
        category: content.category ?? null,
        explanation: content.explanation ?? null,
      };
    case "error":
      return {
        ...base,
        type: "error",
        message: content.message,
        recoverable: content.recoverable,
        causeCode: content.causeCode ?? null,
        // Provider attribution is a trusted, sanitized part of the public
        // envelope. Keep live SSE errors aligned with the REST transcript.
        ...(content.provider ? { provider: content.provider } : {}),
      };
    case "boot_note":
      return {
        ...base,
        type: "instant_read",
        sourceSessionId: envelope.sessionId,
        text: content.text,
      };
    case "thinking":
    case "tool_use":
    case "tool_result":
    case "sub_agent":
    case "tool_summary":
      return null;
    default: {
      const _never: never = content;
      void _never;
      return null;
    }
  }
}

/** Forget the live session state a lost chat (or, without one, every chat) still holds. */
export function resetProtectedConversationSessionState(taskId?: string): void {
  resetChatSessionStores(taskId);
}

export const useTaskConversationStore = create<TaskConversationState>()((set, get) => {
  const vanilla = createTaskConversationStore({
    onAccessLost: resetProtectedConversationSessionState,
  });
  vanilla.subscribe((state) => set(state, true));
  return { ...vanilla.getState(), ...bindActions(vanilla, get) };
});

registerAuthenticatedStateReset("task-conversation-store", () => {
  useTaskConversationStore.getState().resetAll();
  resetProtectedConversationSessionState();
});

/** The remembered reading position: `setScrollState` rewrites it on every scroll event of the chat. */
const SCROLL_POSITION_FIELDS: ReadonlySet<string> = new Set(["scrollTop", "followsTail"] satisfies Array<
  keyof TaskConversationTaskState
>);

/** Whether two snapshots of a task differ in nothing but the remembered reading position. */
export function differsOnlyInScrollPosition(
  previous: TaskConversationTaskState,
  next: TaskConversationTaskState,
): boolean {
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)] as Array<keyof TaskConversationTaskState>);
  for (const key of keys) {
    if (!SCROLL_POSITION_FIELDS.has(key) && previous[key] !== next[key]) return false;
  }
  return true;
}

/**
 * One task's conversation, for the chat page that renders it. A scroll-only
 * change keeps the previous snapshot, so its `scrollTop`/`followsTail` may be
 * stale: the scroll restore reads them from `getState()` instead. Subscribing to
 * the raw task re-rendered the page, and with it every row of a long chat, on
 * each scroll event.
 */
export function useTaskConversationContent(taskId: string | null): TaskConversationTaskState | null {
  // The last snapshot this reader committed, written after commit so the snapshot read stays pure.
  const committedRef = useRef<{ taskId: string | null; task: TaskConversationTaskState | null }>({
    taskId,
    task: null,
  });
  const getSnapshot = useCallback(() => {
    const next = taskId ? (useTaskConversationStore.getState().tasks[taskId] ?? null) : null;
    const committed = committedRef.current;
    return committed.taskId === taskId && committed.task && next && differsOnlyInScrollPosition(committed.task, next)
      ? committed.task
      : next;
  }, [taskId]);
  const task = useSyncExternalStore(useTaskConversationStore.subscribe, getSnapshot, getSnapshot);
  useLayoutEffect(() => {
    committedRef.current = { taskId, task };
  }, [task, taskId]);
  return task;
}

/**
 * Holds the conversations of `taskIds` for as long as the caller is mounted.
 * The tab workspace holds every open chat tab's conversation this way, so a tab
 * whose page was unmounted comes back with its loaded history and reading
 * position. A changed set takes the new holds before letting the old ones go,
 * so a task in both never looks released.
 */
export function useRetainedTaskConversations(taskIds: readonly string[]): void {
  const key = [...new Set(taskIds)].sort().join("\n");
  const heldRef = useRef(new Map<string, () => void>());
  useEffect(() => {
    const held = heldRef.current;
    const wanted = new Set(key ? key.split("\n") : []);
    for (const taskId of wanted) {
      if (!held.has(taskId)) held.set(taskId, useTaskConversationStore.getState().retainTask(taskId));
    }
    for (const [taskId, release] of held) {
      if (wanted.has(taskId)) continue;
      held.delete(taskId);
      release();
    }
  }, [key]);
  useEffect(
    () => () => {
      const held = heldRef.current;
      for (const release of held.values()) release();
      held.clear();
    },
    [],
  );
}

function bindActions(
  store: StoreApi<TaskConversationState>,
  _get: () => TaskConversationState,
): Pick<
  TaskConversationState,
  | "activateTask"
  | "loadLatest"
  | "loadEarlier"
  | "denyTaskAccess"
  | "adoptSession"
  | "mergeLiveEnvelopes"
  | "mergeOptimisticMessage"
  | "replaceActiveEpoch"
  | "setScrollState"
  | "retainTask"
  | "clearTask"
  | "resetAll"
> {
  return {
    activateTask: (...args) => store.getState().activateTask(...args),
    loadLatest: (...args) => store.getState().loadLatest(...args),
    loadEarlier: (...args) => store.getState().loadEarlier(...args),
    denyTaskAccess: (...args) => store.getState().denyTaskAccess(...args),
    adoptSession: (...args) => store.getState().adoptSession(...args),
    mergeLiveEnvelopes: (...args) => store.getState().mergeLiveEnvelopes(...args),
    mergeOptimisticMessage: (...args) => store.getState().mergeOptimisticMessage(...args),
    replaceActiveEpoch: (...args) => store.getState().replaceActiveEpoch(...args),
    setScrollState: (...args) => store.getState().setScrollState(...args),
    retainTask: (...args) => store.getState().retainTask(...args),
    clearTask: (...args) => store.getState().clearTask(...args),
    resetAll: (...args) => store.getState().resetAll(...args),
  };
}

export function isTaskConversationSessionActive(
  task: TaskConversationTaskState | null,
  sourceSessionId: string,
): boolean {
  return task?.activeSessionId === sourceSessionId;
}

export function buildTaskConversationCheckpoints(
  items: readonly TaskConversationItem[],
): readonly ChatMessageCheckpoint[] {
  return items.flatMap((item) => {
    if (item.type !== "message" || item.role !== "user") return [];
    const label = item.text.replace(/\s+/g, " ").trim() || "Message";
    return [
      {
        id: item.id,
        sessionId: item.sourceSessionId,
        label,
        authorName: item.author?.name.trim() || null,
        createdAt: item.createdAt,
      },
    ];
  });
}
