import type { Task } from "../stores/task-store";
import { TASK_DISPLAY_STATUS } from "./status";

export type TaskListMutation =
  | {
      generation: number;
      kind: "upsert";
      task: Task;
      patch: Partial<Task>;
    }
  | {
      generation: number;
      kind: "delete";
      phase: "pending";
      removedTask: Task | null;
      removedIndex: number;
    }
  | {
      generation: number;
      kind: "delete";
      phase: "committed";
    };

export interface TaskListReconciliation {
  tasks: Task[];
  acknowledgedMutationIds: string[];
}

/**
 * Merge a fresh server task list with locally-held tasks, preserving SSE-set
 * and optimistic-flip fields the server may not yet reflect.
 *
 * Pure function — no store reads, no side effects. Extracted from `task-store`
 * `fetchTasks` for testability. See §4 #5 / §4 #6 / §4 #19 for the races this
 * defends against:
 *   - SSE step events set artifactRunId / artifactPhase before the server's
 *     tasks query reflects the write (replication lag).
 *   - `handleGenerate` optimistically flips `task.status` → "accepted" and
 *     sets `runId` BEFORE the POST /agent round-trip completes. A concurrent
 *     `fetchTasks` would otherwise downgrade the optimistic state back to
 *     "draft" because the server's `latest_run` is still null.
 *
 * Rules:
 *   - Server ordering wins (returns the server's array order).
 *   - Tasks absent from the server list are dropped (covers server-side delete).
 *   - New server tasks (no local match) pass through untouched.
 *   - For every matching pair, merge policy:
 *       * `artifactRunId` / `artifactPhase`: local wins IFF server value is null.
 *       * `status` + `runId`: if the local task already has a runId OR the
 *         caller signals an in-flight generation (via `inFlightTaskIds`), AND
 *         the server is trying to downgrade to "draft", keep the local pair.
 *       * All other fields: server wins.
 */
export function mergeTaskListWithLocalState(
  serverTasks: Task[],
  existingTasks: Task[],
  inFlightTaskIds: Record<string, boolean> = {},
): Task[] {
  return reconcileTaskListWithLocalMutations(serverTasks, existingTasks, inFlightTaskIds, {}, {}).tasks;
}

function requestCanAcknowledge(
  id: string,
  mutation: TaskListMutation,
  mutationGenerationsAtRequestStart: Readonly<Record<string, number>>,
): boolean {
  return (mutationGenerationsAtRequestStart[id] ?? 0) >= mutation.generation;
}

function serverMatchesPatch(serverTask: Task, patch: Partial<Task>): boolean {
  return Object.entries(patch).every(([key, value]) => Object.is(serverTask[key as keyof Task], value));
}

/**
 * The per-pair field merge shared by the full-list reconcile and partial-page
 * ingest: local `artifactRunId`/`artifactPhase` survive a null from the server
 * (SSE runs ahead of the tasks query), and a local non-draft `status`/`runId`
 * pair survives a server draft downgrade while a generation is in flight.
 */
function mergeTaskFields(serverTask: Task, prev: Task | undefined, inFlight: boolean): Task {
  const localHasRun = !!prev?.runId || inFlight;
  const serverDowngradedToDraft =
    serverTask.status === TASK_DISPLAY_STATUS.DRAFT && prev?.status !== TASK_DISPLAY_STATUS.DRAFT;
  const merged = {
    ...serverTask,
    artifactRunId: serverTask.artifactRunId ?? prev?.artifactRunId ?? null,
    artifactPhase: serverTask.artifactPhase ?? prev?.artifactPhase ?? null,
    ...(prev && localHasRun && serverDowngradedToDraft ? { status: prev.status, runId: prev.runId } : {}),
  };
  return prev && sameTask(merged, prev) ? prev : merged;
}

/**
 * Whether two rows carry the same data. Rows are flat apart from a few small
 * arrays (participants, preview kinds), which compare by value.
 */
export function sameTask(a: Task, b: Task): boolean {
  if (a === b) return true;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    const left = a[key as keyof Task];
    const right = b[key as keyof Task];
    if (Object.is(left, right)) continue;
    if (Array.isArray(left) && Array.isArray(right) && JSON.stringify(left) === JSON.stringify(right)) continue;
    return false;
  }
  return true;
}

/** A pending local patch over a merged row, reusing `prev` when nothing changed. */
function withPatch(merged: Task, patch: Partial<Task>, prev: Task | undefined): Task {
  const patched = { ...merged, ...patch };
  return prev && sameTask(patched, prev) ? prev : patched;
}

/** Whether two lists hold the very same row objects in the same order. */
export function sameTaskRows(a: readonly Task[], b: readonly Task[]): boolean {
  return a.length === b.length && a.every((task, index) => task === b[index]);
}

export interface TaskListPageMerge {
  tasks: Task[];
}

/**
 * Merge ONE fetched cursor page into the cached list.
 *
 * Absence is not deletion here, and that is the whole point. A page carries no
 * evidence about the ids it did not return, so every cached task outside
 * `pageTasks` is retained at its exact position and by reference — project
 * surfaces filter this same cache by `projectId` (`selectProjectChats`), and a
 * 24-row page must never be allowed to hide a project's older chats.
 *
 * Note the return type carries no `acknowledgedMutationIds`. A partial page may
 * never retire a rename or a delete tombstone, so this function structurally
 * cannot report one — the rule is a type, not a comment. Use
 * `reconcileTaskListWithLocalMutations` when the response really is the whole
 * list and server absence is authoritative.
 */
export function mergeTaskListPage(
  pageTasks: Task[],
  existingTasks: Task[],
  inFlightTaskIds: Record<string, boolean>,
  mutations: Readonly<Record<string, TaskListMutation>>,
): TaskListPageMerge {
  const pageById = new Map(pageTasks.map((task) => [task.id, task]));
  const tasks: Task[] = [];
  for (const cached of existingTasks) {
    const incoming = pageById.get(cached.id);
    if (!incoming) {
      // Outside this page's authority — keep the cached row untouched.
      tasks.push(cached);
      continue;
    }
    pageById.delete(cached.id);
    const mutation = mutations[cached.id];
    if (mutation?.kind === "delete") continue;
    const merged = mergeTaskFields(incoming, cached, !!inFlightTaskIds[cached.id]);
    tasks.push(mutation?.kind === "upsert" ? withPatch(merged, mutation.patch, cached) : merged);
  }
  // Rows this page returned that the cache had never seen: a chat created
  // between the walk and this page belongs on the list, a deleted one does not.
  for (const incoming of pageById.values()) {
    const mutation = mutations[incoming.id];
    if (mutation?.kind === "delete") continue;
    const merged = mergeTaskFields(incoming, undefined, !!inFlightTaskIds[incoming.id]);
    tasks.push(mutation?.kind === "upsert" ? { ...merged, ...mutation.patch } : merged);
  }
  return { tasks };
}

/**
 * Extends the field-level task merge with store-owned causal upserts and
 * tombstones. An older response cannot overwrite a same-id patch or resurrect a
 * deletion; an id with no causal record still follows authoritative server
 * presence/absence.
 */
export function reconcileTaskListWithLocalMutations(
  serverTasks: Task[],
  existingTasks: Task[],
  inFlightTaskIds: Record<string, boolean>,
  mutations: Readonly<Record<string, TaskListMutation>>,
  mutationGenerationsAtRequestStart: Readonly<Record<string, number>>,
): TaskListReconciliation {
  const existingById = new Map(existingTasks.map((t) => [t.id, t]));
  const serverIds = new Set(serverTasks.map((task) => task.id));
  const acknowledgedMutationIds: string[] = [];
  const tasks = serverTasks.flatMap((t) => {
    const mutation = mutations[t.id];
    if (mutation?.kind === "delete") return [];
    const prev = existingById.get(t.id);
    if (!prev && !mutation) return [t];
    const fieldMerged = mergeTaskFields(t, prev, !!inFlightTaskIds[t.id]);
    if (!mutation) return [fieldMerged];
    if (
      requestCanAcknowledge(t.id, mutation, mutationGenerationsAtRequestStart) &&
      serverMatchesPatch(t, mutation.patch)
    ) {
      acknowledgedMutationIds.push(t.id);
      return [fieldMerged];
    }
    return [withPatch(fieldMerged, mutation.patch, prev)];
  });

  for (const [id, mutation] of Object.entries(mutations)) {
    if (serverIds.has(id)) continue;
    if (mutation.kind === "upsert") {
      tasks.push(mutation.task);
      continue;
    }
    if (mutation.phase === "committed" && requestCanAcknowledge(id, mutation, mutationGenerationsAtRequestStart)) {
      acknowledgedMutationIds.push(id);
    }
  }

  return { tasks, acknowledgedMutationIds };
}

/** A row's newest-activity time in ms, the order `GET /tasks` sorts by. */
export function taskActivityMs(task: Task): number {
  const parsed = Date.parse(task.lastActivityAt ?? task.createdAt);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

/**
 * Cached rows a newest-first page says nothing about.
 *
 * `GET /tasks` orders by newest activity. A page that has more behind it is
 * therefore authoritative only down to its oldest row: a cached row at least as
 * new that the page did not return is gone (archived, deleted, access lost),
 * while a strictly older one simply lives on a later page and stays. Ties stay
 * too — the cutoff may fall between two rows with the same timestamp.
 *
 * Returns those older rows, by reference and in cache order, for the caller to
 * append after the page. An empty page proves nothing about anything, so every
 * cached row it did not return is kept.
 */
export function rowsBeyondTaskPage(existingTasks: readonly Task[], pageTasks: readonly Task[]): Task[] {
  const pageIds = new Set(pageTasks.map((task) => task.id));
  const oldest = pageTasks.length > 0 ? Math.min(...pageTasks.map(taskActivityMs)) : Number.POSITIVE_INFINITY;
  return existingTasks.filter((task) => !pageIds.has(task.id) && taskActivityMs(task) <= oldest);
}

/**
 * Merge one page of a scoped list (one project's chats, the user's own chats)
 * into the cached list.
 *
 * Rows outside the scope (`inScope` false) are untouched. In-scope cached rows
 * the page did not list are dropped when they are as new as its oldest row
 * (archived, moved, deleted) and kept when older (they live on a later page) or
 * when they are a local create the server has not answered yet. `hasMore` false
 * means the page is the whole scope.
 */
export function mergeScopedTaskPage(
  inScope: (task: Task) => boolean,
  pageTasks: Task[],
  hasMore: boolean,
  cache: {
    tasks: Task[];
    generatingTasks: Record<string, boolean>;
    taskListMutations: Readonly<Record<string, TaskListMutation>>;
  },
): Task[] {
  const listedIds = new Set(pageTasks.map((task) => task.id));
  const scopedRows = cache.tasks.filter(inScope);
  const olderIds = new Set(hasMore ? rowsBeyondTaskPage(scopedRows, pageTasks).map((task) => task.id) : []);
  const merged = mergeTaskListPage(pageTasks, cache.tasks, cache.generatingTasks, cache.taskListMutations).tasks;
  return merged.filter(
    (task) =>
      !inScope(task) ||
      listedIds.has(task.id) ||
      olderIds.has(task.id) ||
      cache.taskListMutations[task.id]?.kind === "upsert",
  );
}
