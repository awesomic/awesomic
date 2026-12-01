import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as tasksApi from "../../api/tasks";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import type { Task } from "../task-store";

installStoragePolyfills();

const { useTaskStore, mostRecentTasksForCache, PERSISTED_TASK_CACHE_LIMIT } = await import("../task-store");

function task(): Task {
  return {
    id: "task-cached",
    title: "Cached task",
    brief: "Build a landing page",
    runId: null,
    artifactRunId: null,
    status: "draft",
    createdAt: "2026-08-30T12:00:00.000Z",
    artifactPhase: null,
    commentRunId: null,
    creatorName: null,
    externalOrigin: null,
    createdBy: null,
    hasVariations: false,
    hasMultiPage: false,
    latestRunParentId: null,
    projectId: null,
    participants: [],
  };
}

beforeEach(() => {
  installStoragePolyfills();
  useTaskStore.setState({
    tasks: [],
    loading: false,
    error: null,
    cacheTruncated: false,
    generatingTasks: {},
    pendingRemovalIds: {},
    removalStartedAfterFetch: {},
  });
});

afterEach(() => {
  useTaskStore.setState({
    tasks: [],
    loading: false,
    error: null,
    cacheTruncated: false,
    generatingTasks: {},
    pendingRemovalIds: {},
    removalStartedAfterFetch: {},
  });
});

describe("task-store persistence", () => {
  test("an update that leaves the cached list alone does not rewrite storage", () => {
    useTaskStore.setState({ tasks: [task()] });
    const write = spyOn(globalThis.localStorage, "setItem");
    try {
      useTaskStore.setState({ loading: true });
      useTaskStore.setState({ error: "offline", generatingTasks: { "task-cached": true } });
      expect(write).not.toHaveBeenCalled();

      useTaskStore.getState().updateTask("task-cached", { title: "Renamed" });
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      write.mockRestore();
    }
  });

  test("rehydrates tasks and skips the loading flag while refreshing a warm list", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.tasks, JSON.stringify({ state: { tasks: [task()] }, version: 1 }));
    await useTaskStore.persist.rehydrate();
    expect(useTaskStore.getState().tasks).toEqual([task()]);

    let resolveFetch!: (value: Awaited<ReturnType<typeof tasksApi.fetchTaskPage>>) => void;
    const fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(
        () =>
          new Promise<Awaited<ReturnType<typeof tasksApi.fetchTaskPage>>>((resolve) => {
            resolveFetch = resolve;
          }),
      ) as typeof tasksApi.fetchTaskPage,
    );

    const refresh = useTaskStore.getState().fetchTasks();

    expect(useTaskStore.getState().loading).toBe(false);
    expect(useTaskStore.getState().tasks).toEqual([task()]);
    resolveFetch({ tasks: [], nextCursor: null, previewBackfillScheduled: 0 });
    await refresh;
    fetchSpy.mockRestore();
  });

  test("a held task is still held after a reload, before the list comes back", async () => {
    const held = { ...task(), holdReason: "billing" as const };
    globalThis.localStorage.setItem(STORAGE_KEYS.tasks, JSON.stringify({ state: { tasks: [held] }, version: 1 }));
    await useTaskStore.persist.rehydrate();
    expect(useTaskStore.getState().tasks[0]?.holdReason).toBe("billing");
  });

  test("a stopped task survives a reload instead of dropping the cached list", async () => {
    const stopped = { ...task(), status: "stopped" as const };
    globalThis.localStorage.setItem(STORAGE_KEYS.tasks, JSON.stringify({ state: { tasks: [stopped] }, version: 1 }));
    await useTaskStore.persist.rehydrate();
    expect(useTaskStore.getState().tasks[0]?.status).toBe("stopped");
  });

  test("persists only the cache fields and drops an incompatible cache version", async () => {
    useTaskStore.setState({
      tasks: [task()],
      cacheTruncated: true,
      generatingTasks: { "task-cached": true },
      pendingRemovalIds: { "task-cached": true },
      removalStartedAfterFetch: { "task-cached": 1 },
    });
    const persisted = JSON.parse(globalThis.localStorage.getItem(STORAGE_KEYS.tasks) ?? "null");
    // `truncated` rides along deliberately; the transient fields above must not.
    expect(persisted.state).toEqual({ tasks: [task()], truncated: false });

    globalThis.localStorage.setItem(STORAGE_KEYS.tasks, JSON.stringify({ state: { tasks: [task()] }, version: 0 }));
    await useTaskStore.persist.rehydrate();

    expect(useTaskStore.getState().tasks).toEqual([]);
    expect(useTaskStore.getState().generatingTasks).toEqual({ "task-cached": true });
    expect(useTaskStore.getState().cacheTruncated).toBe(false);
  });

  test.each([
    ["a missing outer state", undefined],
    ["a null outer state", null],
    ["non-array tasks", { tasks: "oops" }],
    ["a null task", { tasks: [null] }],
    ["a task without load-bearing fields", { tasks: [{}] }],
    ["a task with a non-string title", { tasks: [{ ...task(), title: 42 }] }],
    ["a task with an unknown status", { tasks: [{ ...task(), status: "mystery" }] }],
    ["a task with malformed participants", { tasks: [{ ...task(), participants: "oops" }] }],
    ["a task with a non-string project id", { tasks: [{ ...task(), projectId: 42 }] }],
  ] as const)("drops a valid-version cache with %s without throwing", async (_case, state) => {
    useTaskStore.setState({ tasks: [task()] });
    globalThis.localStorage.setItem(
      STORAGE_KEYS.tasks,
      JSON.stringify(state === undefined ? { version: 1 } : { state, version: 1 }),
    );

    await useTaskStore.persist.rehydrate();

    expect(useTaskStore.getState().tasks).toEqual([]);
  });
});

describe("persisted cache bound", () => {
  function taskAt(id: string, lastActivityAt: string | null): Task {
    return { ...task(), id, lastActivityAt, createdAt: "2026-01-01T00:00:00.000Z" };
  }

  test("keeps a short list exactly as it is", () => {
    const tasks = [taskAt("a", "2026-08-01T00:00:00.000Z"), taskAt("b", "2026-08-02T00:00:00.000Z")];
    expect(mostRecentTasksForCache(tasks)).toEqual(tasks);
  });

  test("keeps only the most recent tasks once the list outgrows the cache", () => {
    // The production account that crashed had 324 tasks in one cache entry.
    const tasks = Array.from({ length: 324 }, (_, i) =>
      taskAt(`task-${i}`, `2026-08-${String((i % 28) + 1).padStart(2, "0")}T00:00:00.000Z`),
    );

    const cached = mostRecentTasksForCache(tasks);

    expect(cached).toHaveLength(PERSISTED_TASK_CACHE_LIMIT);
    const oldestKept = cached[cached.length - 1]?.lastActivityAt ?? "";
    const dropped = tasks.filter((t) => !cached.some((c) => c.id === t.id));
    for (const t of dropped) {
      expect(Date.parse(t.lastActivityAt ?? "")).toBeLessThanOrEqual(Date.parse(oldestKept));
    }
  });

  test("falls back to createdAt when a task has never had activity", () => {
    const tasks = [
      { ...taskAt("old", null), createdAt: "2026-01-01T00:00:00.000Z" },
      { ...taskAt("new", null), createdAt: "2026-08-30T00:00:00.000Z" },
    ];
    expect(mostRecentTasksForCache(tasks, 1)[0]?.id).toBe("new");
  });

  test("does not mutate the caller's list", () => {
    const tasks = [taskAt("a", "2026-08-01T00:00:00.000Z"), taskAt("b", "2026-08-09T00:00:00.000Z")];
    mostRecentTasksForCache(tasks, 1);
    expect(tasks.map((t) => t.id)).toEqual(["a", "b"]);
  });

  test("persists a bounded entry through the real persist middleware", () => {
    useTaskStore.setState({
      tasks: Array.from({ length: 250 }, (_, i) =>
        taskAt(`t-${i}`, `2026-08-${String((i % 28) + 1).padStart(2, "0")}T00:00:00.000Z`),
      ),
    });
    useTaskStore.getState().updateTask("t-0", { title: "touched" });

    const raw = globalThis.localStorage.getItem(STORAGE_KEYS.tasks);
    expect(JSON.parse(raw ?? "{}").state.tasks).toHaveLength(PERSISTED_TASK_CACHE_LIMIT);
  });

  test("a truncated cache still warm-starts while consumers revalidate", async () => {
    // Every task-list consumer revalidates on mount, so a partial cache can paint
    // immediately without stranding the user on 200 of their 324 chats.
    const many = Array.from({ length: 250 }, (_, i) =>
      taskAt(`t-${i}`, `2026-08-${String((i % 28) + 1).padStart(2, "0")}T00:00:00.000Z`),
    );
    globalThis.localStorage.setItem(
      STORAGE_KEYS.tasks,
      JSON.stringify({ state: { tasks: many.slice(0, 200), truncated: true }, version: 1 }),
    );

    await useTaskStore.persist.rehydrate();

    expect(useTaskStore.getState().tasks).toHaveLength(200);
    expect(useTaskStore.getState().tasks.map((t) => t.id)).toEqual(many.slice(0, 200).map((t) => t.id));
    expect(useTaskStore.getState().cacheTruncated).toBe(true);
  });

  test("keeps a truncated cache marked after revalidation fails", async () => {
    const cached = Array.from({ length: PERSISTED_TASK_CACHE_LIMIT }, (_, i) =>
      taskAt(`t-${i}`, `2026-08-${String((i % 28) + 1).padStart(2, "0")}T00:00:00.000Z`),
    );
    globalThis.localStorage.setItem(
      STORAGE_KEYS.tasks,
      JSON.stringify({ state: { tasks: cached, truncated: true }, version: 1 }),
    );
    const fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(() => Promise.reject(new Error("network down"))) as typeof tasksApi.fetchTaskPage,
    );

    await useTaskStore.persist.rehydrate();
    await useTaskStore.getState().fetchTasks();

    expect(useTaskStore.getState().tasks).toHaveLength(PERSISTED_TASK_CACHE_LIMIT);
    expect(useTaskStore.getState().cacheTruncated).toBe(true);
    expect(useTaskStore.getState().error).toBe("network down");
    fetchSpy.mockRestore();
  });

  test("an untruncated cache still warm-starts", async () => {
    const few = [taskAt("a", "2026-08-01T00:00:00.000Z"), taskAt("b", "2026-08-02T00:00:00.000Z")];
    globalThis.localStorage.setItem(
      STORAGE_KEYS.tasks,
      JSON.stringify({ state: { tasks: few, truncated: false }, version: 1 }),
    );

    await useTaskStore.persist.rehydrate();

    expect(useTaskStore.getState().tasks.map((t) => t.id)).toEqual(["a", "b"]);
    expect(useTaskStore.getState().cacheTruncated).toBe(false);
  });
});
