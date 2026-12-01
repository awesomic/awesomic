import { toast } from "sonner";
import * as v from "valibot";
import { create, type StateCreator } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import {
  type AgentProvider,
  AgentProviderSchema,
  type AgentSessionStatus,
  AgentSessionStatusSchema,
} from "../api/agent-session";
import { TASK_HOLD_REASONS, type TaskHoldReason, TaskPersonSchema } from "../api/schemas";
import * as tasksApi from "../api/tasks";
import type { ChatParticipant, TaskPerson } from "../api/types";
import {
  mergeScopedTaskPage,
  mergeTaskListPage,
  reconcileTaskListWithLocalMutations,
  rowsBeyondTaskPage,
  sameTaskRows,
  type TaskListMutation,
} from "../lib/merge-task-list";
import { serverTaskToTask } from "../lib/server-task-to-task";
import { skipUnchangedPersistWrites } from "../lib/skip-unchanged-persist-writes";
import { TASK_DISPLAY_STATUS, type TaskDisplayStatus } from "../lib/status";
import { localStateStorage, STORAGE_KEYS } from "../lib/storage-keys";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";
import { useInboxReadStore } from "./inbox-read-store";

export type { TaskDisplayStatus };

export interface Task {
  id: string;
  /** Which page the task belongs to. Present on every listed row, so the task
   *  route resolves without asking the server; absent only on rows built before
   *  the server carried it. */
  source?: "agent" | "human" | undefined;
  /** "billing" when the first message waits On hold for a plan; Start task releases it. */
  holdReason?: TaskHoldReason | null;
  /** Cached AI-generated label. NULL until Haiku backfill; UI should fall back to brief slice. */
  title: string | null;
  /** Derived on the server from the first user message. */
  brief: string;
  runId: string | null;
  artifactRunId: string | null;
  agentSessionId?: string | null;
  provider?: AgentProvider | null;
  sessionStatus?: AgentSessionStatus | null;
  status: TaskDisplayStatus;
  createdAt: string;
  lastActivityAt?: string | null;
  artifactPhase: string | null;
  commentRunId: string | null;
  creatorName: string | null;
  createdBy: string | null;
  hasVariations: boolean;
  hasMultiPage: boolean;
  /** Parent of the latest run — truthy means the latest run is a revision. */
  latestRunParentId: string | null;
  /** Null for legacy pre-052 tasks (FINAL-PLAN §2.3 #2). UI resolves to Inbox. */
  projectId: string | null;
  /** Distinct human participants (message/comment authors), excluding the requester. */
  participants: ChatParticipant[];
  /** Missing only in stale pre-L6 local fixtures; the server projection is fail-closed false. */
  notificationFollowing?: boolean;
  /** Whether the signed-in person starred this chat; absent when the source did not say. */
  pinned?: boolean;
  /** Server-side read receipt for the current user; null when never acknowledged. */
  readActivityAt?: string | null | undefined;
  contentAt?: string | null | undefined;
  /** Newest message in the chat, for the mobile list preview line. */
  lastMessage?: string | null | undefined;
  lastMessageRole?: string | null | undefined;
  lastMessageAuthorName?: string | null | undefined;
  lastMessageAuthorAvatarUrl?: string | null | undefined;
  externalOrigin?: { clientLabel: string } | null | undefined;
  /** The client's team name, for a Marketplace talent's chat in a client project. */
  clientName?: string | null | undefined;
  thumbnailUrl?: string | null;
  previewCapturedAt?: string | null;
  previewStatus?: "ready" | "blank" | "failed" | null;
  previewSource?: "screenshot" | "collage" | "generated" | null;
  previewContentKinds?: string[];
  lastGoodThumbnailUrl?: string | null;
  /** Set on a task a person assigned (`POST /teammate-tasks`); rows show the other person. */
  assignedTo?: string | null | undefined;
  assignee?: TaskPerson | null | undefined;
  createdByUser?: TaskPerson | null | undefined;
}

export interface Creator {
  id: string;
  name: string;
}

export interface TaskRenameMutationToken {
  taskId: string;
  generation: number;
  previousTitle: string | null;
  previousMutation: TaskListMutation | null;
}

interface TaskStore {
  tasks: Task[];
  loading: boolean;
  error: string | null;
  cacheTruncated: boolean;
  creatorFilter: string;
  allCreators: Creator[];
  /** Internal causal clock for list writes versus background GETs. */
  taskListMutationGeneration: number;
  /** Per-id writes kept until a causally newer list response acknowledges them. */
  taskListMutations: Record<string, TaskListMutation>;
  /**
   * Per-taskId guard for in-flight generation calls.
   * Consumers MUST gate on their own taskId (see CLAUDE.md gotcha #16 — shared
   * state in zustand must self-describe its target).
   */
  generatingTasks: Record<string, boolean>;
  setCreatorFilter: (id: string) => void;
  fetchTasks: () => Promise<void>;
  /**
   * Refresh one project's chats in the cache with one page of that project.
   *
   * The shell refresh reads the team's newest chats, so a quiet project's older
   * chats may not be among them. The project page and its chats panel read the
   * project itself instead. Rows of other projects are left alone; this
   * project's cached rows the page did not list are dropped when they are as
   * new as its oldest row (archived, moved, deleted), kept when older.
   */
  fetchProjectTasks: (projectId: string) => Promise<void>;
  /**
   * Refresh the user's own newest chats — the sidebar's Recents rail — with
   * one small `scope=mine` page, same merge rules as `fetchProjectTasks`. The
   * shell refresh reads the team's newest chats, which may hold none of a quiet
   * member's own.
   */
  fetchOwnRecentTasks: (userId: string, limit: number) => Promise<void>;
  /**
   * Merge one fetched cursor page into the cached list.
   *
   * Absence is not deletion: every cached task outside `pageTasks` is retained,
   * `cacheTruncated` is left alone, and no mutation record is cleared, because a
   * page carries no evidence about the ids it did not return.
   *
   * Pass the sequence claimed by `claimTaskFetchSequence` before the request went
   * out, so an archive that began while the page was in flight is not undone by
   * its response.
   *
   * Only a paginated list fetch may call this. Never hand it a list assembled by
   * hand.
   */
  ingestTaskPage: (pageTasks: Task[], fetchedAtSequence: number) => void;
  createTask: (
    data: { title?: string | null; brief?: string; projectId?: string | null },
    options?: { idempotencyKey?: string },
  ) => Promise<Task>;
  deleteTask: (id: string) => Promise<boolean>;
  /** Remove stale cached chats after their parent project is archived. */
  removeTasksForProject: (projectId: string) => void;
  /** Drops one task from the local list without touching the server. */
  removeTaskLocally: (id: string) => void;
  /**
   * Ids optimistically hidden while their archive request is still in flight.
   * Without this guard a refresh that lands before the server has stamped
   * `archived_at` reinstates the row the user just archived.
   */
  pendingRemovalIds: Record<string, boolean>;
  /**
   * Which fetch was newest when each id's removal began. A response from a fetch
   * that STARTED earlier carries a pre-archive snapshot, so it stays barred even
   * after the in-flight guard is lifted — lifting it on the reconciling fetch
   * alone leaves a slower earlier poll free to merge the row back.
   */
  removalStartedAfterFetch: Record<string, number>;
  /** Hides one task immediately and holds it hidden until `endTaskRemoval`. */
  beginTaskRemoval: (id: string) => void;
  endTaskRemoval: (id: string, committed?: boolean) => void;
  duplicateTask: (id: string) => Promise<Task | null>;
  updateTask: (id: string, patch: Partial<Task>) => void;
  /** Optimistic rename plus the exact generation needed for a safe rollback. */
  beginTaskRename: (id: string, title: string) => TaskRenameMutationToken | null;
  /** Rolls back only while the failed rename still owns the current generation. */
  rollbackTaskRename: (token: TaskRenameMutationToken) => void;
  /**
   * Atomic claim — returns `true` if this caller acquired the guard and should
   * proceed with the API call, `false` if another caller is already in-flight
   * for the same task. Pair every `true` result with a matching `endGenerate`.
   */
  beginGenerate: (taskId: string) => boolean;
  endGenerate: (taskId: string) => void;
}

/** Dates every task-list request against removals, including Recents pages. */
let taskListRequestSequence = 0;
/** Invalidates only superseded authoritative full-cache walks. */
let authoritativeFetchSequence = 0;

/**
 * Claim the sequence number a list request will be dated against.
 *
 * A paginated caller outside this module (Recents' own page fetch) needs the
 * same removal guard `fetchTasks` gets: claim before the request goes out, hand
 * the value back to `ingestTaskPage`, and an archive that started meanwhile
 * wins over the older response.
 */
export function claimTaskFetchSequence(): number {
  return ++taskListRequestSequence;
}
/**
 * Rows the shell's task cache reads per refresh: one page, never a cursor walk.
 *
 * Wire-visible as `?limit=` on `GET /tasks` (the route's own default). The route
 * orders by newest activity, so every chat that changed since the last refresh
 * is on this page; older rows already in the cache stay as they are.
 */
export const TASK_CACHE_PAGE_SIZE = 200;

/** Rows one project's refresh reads (`?limit=` on `GET /tasks?project=`). */
export const PROJECT_TASKS_PAGE_SIZE = 200;

/** Scoped refreshes in flight, by scope key, so concurrent callers share one request. */
const scopedRefreshesInFlight = new Map<string, Promise<void>>();

/** Coalesces route-level callers so only one task-list request can run at a time. */
const fetchTasksInFlight = new Map<string, { promise: Promise<void>; authoritativeSequence: number }>();

function taskFetchIdentity(creatorFilter: string): string {
  let authToken: string | null = null;
  let cachedUser: string | null = null;
  try {
    authToken = globalThis.localStorage?.getItem(STORAGE_KEYS.authToken) ?? null;
    cachedUser = globalThis.localStorage?.getItem(STORAGE_KEYS.cachedUser) ?? null;
  } catch {
    // Storage may be unavailable in privacy-restricted browser contexts.
  }
  return JSON.stringify([authToken, cachedUser, creatorFilter]);
}

const TASK_STORE_VERSION = 1;

const PersistedTaskSchema = v.object({
  id: v.string(),
  title: v.nullable(v.string()),
  brief: v.string(),
  runId: v.nullable(v.string()),
  artifactRunId: v.nullable(v.string()),
  agentSessionId: v.optional(v.nullable(v.string())),
  provider: v.optional(v.nullable(AgentProviderSchema)),
  sessionStatus: v.optional(v.nullable(AgentSessionStatusSchema)),
  status: v.picklist([
    "accepted",
    "queued",
    "running",
    "compacting",
    "waiting_review",
    "completed",
    "failed",
    "draft",
    "review",
    "stopped",
  ]),
  createdAt: v.string(),
  lastActivityAt: v.optional(v.nullable(v.string())),
  externalOrigin: v.optional(v.nullable(v.object({ clientLabel: v.string() })), null),
  artifactPhase: v.nullable(v.string()),
  commentRunId: v.nullable(v.string()),
  creatorName: v.nullable(v.string()),
  createdBy: v.nullable(v.string()),
  // A reloaded held task must read as held before the list comes back, or its composer opens.
  holdReason: v.optional(v.nullable(v.picklist(TASK_HOLD_REASONS))),
  hasVariations: v.boolean(),
  hasMultiPage: v.boolean(),
  latestRunParentId: v.nullable(v.string()),
  projectId: v.nullable(v.string()),
  participants: v.array(
    v.object({
      userId: v.string(),
      name: v.nullable(v.string()),
      email: v.string(),
      avatarUrl: v.nullable(v.string()),
    }),
  ),
  notificationFollowing: v.optional(v.boolean()),
  pinned: v.optional(v.boolean()),
  readActivityAt: v.optional(v.nullable(v.string())),
  contentAt: v.optional(v.nullable(v.string())),
  lastMessage: v.optional(v.nullable(v.string())),
  lastMessageRole: v.optional(v.nullable(v.string())),
  lastMessageAuthorName: v.optional(v.nullable(v.string())),
  lastMessageAuthorAvatarUrl: v.optional(v.nullable(v.string())),
  thumbnailUrl: v.optional(v.nullable(v.string())),
  previewCapturedAt: v.optional(v.nullable(v.string())),
  previewStatus: v.optional(v.nullable(v.picklist(["ready", "blank", "failed"]))),
  previewSource: v.optional(v.nullable(v.picklist(["screenshot", "collage", "generated"]))),
  previewContentKinds: v.optional(v.array(v.string())),
  lastGoodThumbnailUrl: v.optional(v.nullable(v.string())),
  assignedTo: v.optional(v.nullable(v.string())),
  assignee: v.optional(v.nullable(TaskPersonSchema)),
  createdByUser: v.optional(v.nullable(TaskPersonSchema)),
});

const PersistedTaskStoreSchema = v.object({
  tasks: v.array(PersistedTaskSchema),
  /** Set when the writer dropped tasks to stay inside the storage budget. */
  truncated: v.optional(v.boolean()),
});

function mergePersistedTaskStore(persistedState: unknown, currentState: TaskStore): TaskStore {
  const parsed = v.safeParse(PersistedTaskStoreSchema, persistedState);
  if (!parsed.success) {
    return { ...currentState, tasks: [], cacheTruncated: false };
  }
  // A truncated cache is safe to paint because task-list consumers revalidate
  // on mount. The partial list gives an instant warm start, then `fetchTasks`
  // replaces it with the authoritative server list.
  // Valibot models an absent optional field as `T | undefined`, while Task uses
  // exact optional properties. The runtime object has already passed the full
  // Task-shaped boundary schema, so this cast only bridges that type-system gap.
  return { ...currentState, tasks: parsed.output.tasks as Task[], cacheTruncated: parsed.output.truncated ?? false };
}

/**
 * One page of a scoped list merged into the cache (see `mergeScopedTaskPage`),
 * shared by concurrent callers of the same scope.
 */
function refreshTaskScope(
  key: string,
  query: tasksApi.FetchTasksOptions,
  inScope: (task: Task) => boolean,
  set: Parameters<StateCreator<TaskStore>>[0],
): Promise<void> {
  // Keyed and checked by the signed-in identity, like `fetchTasks`: a request
  // that left for one account must neither serve nor fill another's cache.
  const identity = taskFetchIdentity("");
  const flightKey = `${identity}|${key}`;
  const inFlight = scopedRefreshesInFlight.get(flightKey);
  if (inFlight) return inFlight;
  const refresh = async () => {
    // Claimed before the request leaves, so an archive that starts meanwhile
    // still outranks this response.
    const fetchedAtSequence = claimTaskFetchSequence();
    const page = await tasksApi.fetchTaskPage(query);
    if (taskFetchIdentity("") !== identity) return;
    const tasks = page.tasks.map(serverTaskToTask);
    useInboxReadStore
      .getState()
      .hydrateFromServer(tasks.map((task) => ({ id: task.id, readActivityAt: task.readActivityAt })));
    set((state) => {
      const next = mergeScopedTaskPage(inScope, tasks, page.nextCursor !== null, state).filter(
        (task) =>
          !state.pendingRemovalIds[task.id] && (state.removalStartedAfterFetch[task.id] ?? -1) < fetchedAtSequence,
      );
      return sameTaskRows(next, state.tasks) ? state : { tasks: next };
    });
  };
  const promise = refresh().finally(() => scopedRefreshesInFlight.delete(flightKey));
  scopedRefreshesInFlight.set(flightKey, promise);
  return promise;
}

const taskStoreState: StateCreator<TaskStore> = (set, get) => ({
  tasks: [],
  loading: false,
  error: null,
  cacheTruncated: false,
  creatorFilter: "",
  allCreators: [],
  taskListMutationGeneration: 0,
  taskListMutations: {},
  generatingTasks: {},
  pendingRemovalIds: {},
  removalStartedAfterFetch: {},

  setCreatorFilter: (id: string) => set({ creatorFilter: id }),

  fetchTasks: () => {
    const fetchAndSettle = async (allowSettleRefetch: boolean, identity: string): Promise<void> => {
      const startedAt = ++taskListRequestSequence;
      const authoritativeSequence = ++authoritativeFetchSequence;
      const { creatorFilter } = get();
      const mutationGenerationsAtRequestStart = Object.fromEntries(
        Object.entries(get().taskListMutations).map(([id, mutation]) => [id, mutation.generation]),
      );
      // Stale-while-revalidate: only flash the skeleton on the first-ever load.
      // Any subsequent refetch (route change, another mounted view, filter switch)
      // keeps showing the current list until the response lands — no flicker.
      const isFirstLoad = get().tasks.length === 0;
      if (isFirstLoad) {
        set({ loading: true, error: null });
      } else {
        set({ error: null });
      }
      try {
        // One page, never a cursor walk. Walking pages on every refresh put one
        // ~1 s list query per page behind each page load and starved production's
        // connection pool. The route orders by newest activity, so this page holds
        // every chat that changed since the last refresh; rows the cache already
        // has from further back are kept (see `rowsBeyondTaskPage`). Recents pages
        // further back on its own (`loadMore`), and an older chat opened by link
        // loads through `GET /tasks/:id`.
        const page = await tasksApi.fetchTaskPage({
          limit: TASK_CACHE_PAGE_SIZE,
          ...(creatorFilter ? { creator: creatorFilter } : {}),
        });
        const previewBackfillScheduled = page.previewBackfillScheduled;
        // Two independent staleness facts, and each catches what the other cannot.
        // `identity` catches a filter the user has already left without starting a
        // new fetch. `authoritativeFetchSequence` catches a newer authoritative
        // fetch for this same identity, which the identity check cannot see,
        // without letting a page-local Recents request cancel the global cache
        // refresh. An older fetch can finish after a newer one. Only
        // the newest authoritative fetch owns any settled store state —
        // even clearing `loading` would make the current filter look finished while
        // it is still pending.
        if (identity !== taskFetchIdentity(get().creatorFilter)) return;
        if (authoritativeSequence !== authoritativeFetchSequence) return;
        const tasks = page.tasks.map(serverTaskToTask);
        useInboxReadStore
          .getState()
          .hydrateFromServer(tasks.map((task) => ({ id: task.id, readActivityAt: task.readActivityAt })));

        set((state) => {
          // Read local state after the await so optimistic writes and SSE updates
          // that landed while this request was in flight remain visible.
          const result = reconcileTaskListWithLocalMutations(
            tasks,
            state.tasks,
            state.generatingTasks,
            state.taskListMutations,
            mutationGenerationsAtRequestStart,
          );
          // A full answer (no next page) is authoritative for every row; a page
          // with more behind it only for the rows as new as its oldest one.
          const listedIds = new Set(result.tasks.map((task) => task.id));
          const kept = page.nextCursor
            ? rowsBeyondTaskPage(state.tasks, tasks).filter((task) => !listedIds.has(task.id))
            : [];
          const merged = [...result.tasks, ...kept].filter(
            (task) =>
              !state.pendingRemovalIds[task.id] &&
              state.taskListMutations[task.id]?.kind !== "delete" &&
              (state.removalStartedAfterFetch[task.id] ?? -1) < startedAt,
          );
          const taskListMutations = { ...state.taskListMutations };
          for (const id of result.acknowledgedMutationIds) delete taskListMutations[id];

          // Accumulate creators (union with previously seen) so the admin filter
          // dropdown never shrinks when a filter is active and the server returns
          // only one creator's tasks.
          const creatorMap = new Map(state.allCreators.map((c) => [c.id, c.name]));
          for (const task of merged) {
            if (task.createdBy && !creatorMap.has(task.createdBy)) {
              creatorMap.set(task.createdBy, task.creatorName ?? task.createdBy);
            }
          }

          // Unchanged rows keep their objects (see `mergeTaskFields`); when every
          // row is unchanged the list keeps its identity too, so a refresh that
          // brought nothing new re-renders no task consumer.
          return {
            tasks: sameTaskRows(merged, state.tasks) ? state.tasks : merged,
            taskListMutations,
            loading: false,
            cacheTruncated: false,
            allCreators:
              creatorMap.size === state.allCreators.length
                ? state.allCreators
                : [...creatorMap.entries()].map(([id, name]) => ({ id, name })),
          };
        });
        if (allowSettleRefetch && previewBackfillScheduled > 0) {
          window.setTimeout(() => {
            void startFetch(false);
          }, 1_500);
        }
      } catch (err) {
        // A slower request from a filter the user already left, or one a newer
        // fetch has overtaken, does not own any part of the current filter's
        // settled state, including its error.
        if (identity !== taskFetchIdentity(get().creatorFilter)) return;
        if (authoritativeSequence !== authoritativeFetchSequence) return;
        set({
          error: err instanceof Error ? err.message : "Failed to fetch tasks",
          loading: false,
        });
      }
    };
    const startFetch = (allowSettleRefetch: boolean): Promise<void> => {
      const identity = taskFetchIdentity(get().creatorFilter);
      const inFlight = fetchTasksInFlight.get(identity);
      // Coalesce only onto a request that still owns the newest sequence. Switching
      // filter away and back returns to an identity whose earlier request has already
      // been invalidated by a newer one: joining it would resolve without ever
      // settling the filter the user is now looking at, leaving the other filter's
      // list on screen under a loading state that never clears.
      if (inFlight && inFlight.authoritativeSequence === authoritativeFetchSequence) return inFlight.promise;
      const settled = fetchAndSettle(allowSettleRefetch, identity);
      // `fetchAndSettle` claims its sequence synchronously, before its first await.
      const claimedAuthoritativeSequence = authoritativeFetchSequence;
      const promise = settled.finally(() => {
        if (fetchTasksInFlight.get(identity)?.authoritativeSequence === claimedAuthoritativeSequence) {
          fetchTasksInFlight.delete(identity);
        }
      });
      fetchTasksInFlight.set(identity, { promise, authoritativeSequence: claimedAuthoritativeSequence });
      return promise;
    };
    return startFetch(true);
  },

  fetchProjectTasks: (projectId) =>
    refreshTaskScope(
      `project:${projectId}`,
      { project: projectId, limit: PROJECT_TASKS_PAGE_SIZE },
      (task) => task.projectId === projectId,
      set,
    ),

  // `scope=mine` is the chats the user created or follows (tagged in, or followed by hand).
  fetchOwnRecentTasks: (userId, limit) =>
    refreshTaskScope(
      `mine:${userId}:${limit}`,
      { scope: "mine", limit },
      (task) => task.createdBy === userId || task.notificationFollowing === true,
      set,
    ),

  ingestTaskPage: (pageTasks, fetchedAtSequence) => {
    if (pageTasks.length === 0) return;
    set((state) => {
      const merged = mergeTaskListPage(pageTasks, state.tasks, state.generatingTasks, state.taskListMutations);
      // Same archive guards as the authoritative commit: a row hidden pending its
      // archive request, or archived after this request left, must not come back.
      const tasks = merged.tasks.filter(
        (task) =>
          !state.pendingRemovalIds[task.id] && (state.removalStartedAfterFetch[task.id] ?? -1) < fetchedAtSequence,
      );
      // Deliberately nothing else: `loading`, `error` and `cacheTruncated` belong to
      // the authoritative walk's lifecycle, and `taskListMutations` may not be
      // acknowledged from a partial response.
      if (sameTaskRows(tasks, state.tasks)) return state;
      return { tasks };
    });
  },

  deleteTask: async (id) => {
    try {
      await tasksApi.deleteTask(id);
      set((state) => {
        const generation = state.taskListMutationGeneration + 1;
        return {
          tasks: state.tasks.filter((task) => task.id !== id),
          taskListMutationGeneration: generation,
          taskListMutations: {
            ...state.taskListMutations,
            [id]: { generation, kind: "delete", phase: "committed" },
          },
        };
      });
      toast.success("Task deleted");
      return true;
    } catch (err) {
      console.error("deleteTask failed:", err);
      toast.error("Failed to delete task");
      return false;
    }
  },

  removeTaskLocally: (id) =>
    set((state) => {
      const generation = state.taskListMutationGeneration + 1;
      return {
        tasks: state.tasks.filter((task) => task.id !== id),
        taskListMutationGeneration: generation,
        taskListMutations: {
          ...state.taskListMutations,
          [id]: { generation, kind: "delete", phase: "committed" },
        },
      };
    }),

  beginTaskRemoval: (id) =>
    set((state) => {
      const removedIndex = state.tasks.findIndex((task) => task.id === id);
      const removedTask = removedIndex >= 0 ? (state.tasks[removedIndex] ?? null) : null;
      const generation = state.taskListMutationGeneration + 1;
      return {
        tasks: state.tasks.filter((task) => task.id !== id),
        pendingRemovalIds: { ...state.pendingRemovalIds, [id]: true },
        removalStartedAfterFetch: { ...state.removalStartedAfterFetch, [id]: taskListRequestSequence },
        taskListMutationGeneration: generation,
        taskListMutations: {
          ...state.taskListMutations,
          [id]: { generation, kind: "delete", phase: "pending", removedTask, removedIndex },
        },
      };
    }),

  endTaskRemoval: (id, committed = false) =>
    set((state) => {
      const pendingRemovalIds = { ...state.pendingRemovalIds };
      delete pendingRemovalIds[id];
      const removalStartedAfterFetch = { ...state.removalStartedAfterFetch };
      const taskListMutations = { ...state.taskListMutations };
      const mutation = taskListMutations[id];
      if (!committed) {
        // Undo retires the removal completely, so every response may show the
        // restored row again.
        delete removalStartedAfterFetch[id];
        if (mutation?.kind === "delete") delete taskListMutations[id];
        const tasks =
          mutation?.kind === "delete" &&
          mutation.phase === "pending" &&
          mutation.removedTask &&
          !state.tasks.some((task) => task.id === id)
            ? [
                ...state.tasks.slice(0, Math.min(mutation.removedIndex, state.tasks.length)),
                mutation.removedTask,
                ...state.tasks.slice(Math.min(mutation.removedIndex, state.tasks.length)),
              ]
            : state.tasks;
        return { tasks, pendingRemovalIds, removalStartedAfterFetch, taskListMutations };
      }
      // Keep the request-date marker for the rest of this browser session. The
      // authoritative cache walk may acknowledge and clear the delete mutation
      // while an older Recents page is still in flight; without this marker that
      // stale partial page could resurrect the archived row. A later request has
      // a greater sequence and is unaffected.
      const generation = state.taskListMutationGeneration + 1;
      taskListMutations[id] = { generation, kind: "delete", phase: "committed" };
      return {
        pendingRemovalIds,
        removalStartedAfterFetch,
        taskListMutationGeneration: generation,
        taskListMutations,
      };
    }),

  removeTasksForProject: (projectId) =>
    set((state) => {
      const removedTaskIds = new Set<string>();
      const tasks = state.tasks.filter((task) => {
        if (task.projectId !== projectId) return true;
        removedTaskIds.add(task.id);
        return false;
      });
      if (tasks.length === state.tasks.length) return state;
      let generation = state.taskListMutationGeneration;
      const taskListMutations = { ...state.taskListMutations };
      for (const id of removedTaskIds) {
        generation += 1;
        taskListMutations[id] = { generation, kind: "delete", phase: "committed" };
      }
      return {
        tasks,
        taskListMutationGeneration: generation,
        taskListMutations,
        generatingTasks: Object.fromEntries(
          Object.entries(state.generatingTasks).filter(([taskId]) => !removedTaskIds.has(taskId)),
        ),
      };
    }),

  createTask: async (data, options) => {
    const serverTask = await tasksApi.createTask(data, options);
    const task = serverTaskToTask(serverTask);
    set((state) => {
      const generation = state.taskListMutationGeneration + 1;
      return {
        tasks: [...state.tasks.filter((current) => current.id !== task.id), task],
        taskListMutationGeneration: generation,
        taskListMutations: {
          ...state.taskListMutations,
          [task.id]: { generation, kind: "upsert", task, patch: { id: task.id } },
        },
      };
    });
    return task;
  },

  duplicateTask: async (id) => {
    try {
      const serverTask = await tasksApi.duplicateTask(id);
      const task = serverTaskToTask(serverTask);
      set((state) => {
        const generation = state.taskListMutationGeneration + 1;
        return {
          tasks: [...state.tasks.filter((current) => current.id !== task.id), task],
          taskListMutationGeneration: generation,
          taskListMutations: {
            ...state.taskListMutations,
            [task.id]: { generation, kind: "upsert", task, patch: { id: task.id } },
          },
        };
      });
      toast.success("Chat duplicated");
      return task;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to duplicate chat";
      toast.error(message);
      return null;
    }
  },

  updateTask: (id, patch) =>
    set((state) => {
      const current = state.tasks.find((task) => task.id === id);
      if (!current) return state;
      const updated = { ...current, ...patch };
      if (!("title" in patch)) {
        const existingMutation = state.taskListMutations[id];
        return {
          tasks: state.tasks.map((task) => (task.id === id ? updated : task)),
          ...(existingMutation?.kind === "upsert"
            ? {
                taskListMutations: {
                  ...state.taskListMutations,
                  [id]: { ...existingMutation, task: updated },
                },
              }
            : {}),
        };
      }
      const generation = state.taskListMutationGeneration + 1;
      const previousMutation = state.taskListMutations[id];
      const previousPatch = previousMutation?.kind === "upsert" ? previousMutation.patch : {};
      return {
        tasks: state.tasks.map((task) => (task.id === id ? updated : task)),
        taskListMutationGeneration: generation,
        taskListMutations: {
          ...state.taskListMutations,
          [id]: {
            generation,
            kind: "upsert",
            task: updated,
            patch: { ...previousPatch, title: patch.title },
          },
        },
      };
    }),

  beginTaskRename: (id, title) => {
    let token: TaskRenameMutationToken | null = null;
    set((state) => {
      const current = state.tasks.find((task) => task.id === id);
      if (!current) return state;
      const previousMutation = state.taskListMutations[id] ?? null;
      const generation = state.taskListMutationGeneration + 1;
      const updated = { ...current, title };
      token = { taskId: id, generation, previousTitle: current.title, previousMutation };
      const previousPatch = previousMutation?.kind === "upsert" ? previousMutation.patch : {};
      return {
        tasks: state.tasks.map((task) => (task.id === id ? updated : task)),
        taskListMutationGeneration: generation,
        taskListMutations: {
          ...state.taskListMutations,
          [id]: {
            generation,
            kind: "upsert",
            task: updated,
            patch: { ...previousPatch, title },
          },
        },
      };
    });
    return token;
  },

  rollbackTaskRename: (token) =>
    set((state) => {
      const currentMutation = state.taskListMutations[token.taskId];
      if (currentMutation?.kind !== "upsert" || currentMutation.generation !== token.generation) return state;
      const currentTask = state.tasks.find((task) => task.id === token.taskId);
      if (!currentTask) return state;
      const restoredTask = { ...currentTask, title: token.previousTitle };
      const taskListMutations = { ...state.taskListMutations };
      if (token.previousMutation?.kind === "upsert") {
        taskListMutations[token.taskId] = { ...token.previousMutation, task: restoredTask };
      } else if (token.previousMutation?.kind === "delete") {
        taskListMutations[token.taskId] = token.previousMutation;
      } else {
        delete taskListMutations[token.taskId];
      }
      return {
        tasks: state.tasks.map((task) => (task.id === token.taskId ? restoredTask : task)),
        taskListMutations,
      };
    }),

  beginGenerate: (taskId) => {
    if (get().generatingTasks[taskId]) return false;
    set((state) => ({ generatingTasks: { ...state.generatingTasks, [taskId]: true } }));
    return true;
  },

  endGenerate: (taskId) =>
    set((state) => {
      if (!state.generatingTasks[taskId]) return state;
      const next = { ...state.generatingTasks };
      delete next[taskId];
      return { generatingTasks: next };
    }),
});

/**
 * How many tasks the warm-start cache keeps.
 *
 * This cache exists to paint a list instantly on boot; `fetchTasks` replaces it
 * with the server's answer moments later, so it never needs to be complete. It
 * used to persist every task a user had ever opened, which on production grew
 * past the browser's 5 MB per-origin budget and crashed the app. Bounding it
 * here keeps the entry small no matter how long an account lives.
 */
export const PERSISTED_TASK_CACHE_LIMIT = 200;

function byMostRecentActivity(a: Task, b: Task): number {
  return (b.lastActivityAt ?? b.createdAt).localeCompare(a.lastActivityAt ?? a.createdAt);
}

/** The slice of the list worth caching: the tasks a user is most likely to reopen. */
export function mostRecentTasksForCache(tasks: Task[], limit: number = PERSISTED_TASK_CACHE_LIMIT): Task[] {
  if (tasks.length <= limit) return tasks;
  return [...tasks].sort(byMostRecentActivity).slice(0, limit);
}

let lastCacheSource: Task[] | null = null;
let lastCacheSlice: Task[] = [];

/** `mostRecentTasksForCache`, recomputed only when the list itself changed. */
function cacheSliceOf(tasks: Task[]): Task[] {
  if (tasks !== lastCacheSource) {
    lastCacheSource = tasks;
    lastCacheSlice = mostRecentTasksForCache(tasks);
  }
  return lastCacheSlice;
}

export const useTaskStore = create<TaskStore>()(
  persist(taskStoreState, {
    name: STORAGE_KEYS.tasks,
    // Most store updates leave the cached list alone (a loading flag, a rename
    // in flight); skipping those writes spares a JSON encode and a synchronous
    // storage write per update.
    storage: skipUnchangedPersistWrites(createJSONStorage(() => localStateStorage)),
    version: TASK_STORE_VERSION,
    migrate: (persistedState, version) => (version === TASK_STORE_VERSION ? persistedState : { tasks: [] }),
    merge: mergePersistedTaskStore,
    partialize: (state) => ({
      tasks: cacheSliceOf(state.tasks),
      truncated: state.tasks.length > PERSISTED_TASK_CACHE_LIMIT,
    }),
  }),
);

/** Self-targeted selector: returns `true` iff a run-API call is in flight for this taskId. */
export const useIsGenerating = (taskId: string | null | undefined): boolean =>
  useTaskStore((s) => (taskId ? !!s.generatingTasks[taskId] : false));

/** Flip task.status to "accepted" synchronously, run fn, roll back on reject. Canvas-responsiveness gotcha §4 #6. */
export async function withOptimisticAccept<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
  const store = useTaskStore.getState();
  const prev = store.tasks.find((t) => t.id === taskId)?.status;
  store.updateTask(taskId, { status: TASK_DISPLAY_STATUS.ACCEPTED });
  try {
    return await fn();
  } catch (err) {
    if (prev) useTaskStore.getState().updateTask(taskId, { status: prev });
    throw err;
  }
}

/** The row an archive removed, and whose cache it came from, kept for Undo. */
export interface ArchivedTaskSnapshot {
  id: string;
  /** `null` when only a page knew the row; the lifted removal lets that page show it again. */
  row: Task | null;
  identity: string;
}

/** Take before `beginTaskRemoval`: once an archive commits, the store no longer has the row. */
export function snapshotTaskForUndo(id: string): ArchivedTaskSnapshot {
  const row = useTaskStore.getState().tasks.find((task) => task.id === id) ?? null;
  return { id, row, identity: taskFetchIdentity("") };
}

/**
 * Puts an unarchived chat back without re-reading the chat list.
 *
 * `endTaskRemoval(id, false)` alone cannot bring a committed archive back, so
 * this re-ingests the row the snapshot kept; the next refresh brings it up to
 * date. An Undo that resolves after the account changed restores nothing: the
 * row belongs to the previous account's cache.
 */
export function restoreUnarchivedTask(snapshot: ArchivedTaskSnapshot): void {
  if (taskFetchIdentity("") !== snapshot.identity) return;
  useTaskStore.getState().endTaskRemoval(snapshot.id, false);
  if (!snapshot.row || useTaskStore.getState().tasks.some((task) => task.id === snapshot.id)) return;
  useTaskStore.getState().ingestTaskPage([snapshot.row], claimTaskFetchSequence());
}

interface ActiveTaskStore {
  activeTaskId: string | null;
  setActiveTaskId: (id: string | null) => void;
}

export const useActiveTaskStore = create<ActiveTaskStore>()(
  persist(
    (set) => ({
      activeTaskId: null,
      setActiveTaskId: (id) => set({ activeTaskId: id }),
    }),
    { name: STORAGE_KEYS.activeTask, storage: createJSONStorage(() => localStateStorage) },
  ),
);

registerAuthenticatedStateReset("task-store", () => {
  useTaskStore.setState({
    tasks: [],
    loading: false,
    error: null,
    cacheTruncated: false,
    creatorFilter: "",
    allCreators: [],
    taskListMutationGeneration: 0,
    taskListMutations: {},
    generatingTasks: {},
    pendingRemovalIds: {},
    removalStartedAfterFetch: {},
  });
  useActiveTaskStore.setState({ activeTaskId: null });
});
