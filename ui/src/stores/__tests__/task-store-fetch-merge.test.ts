/**
 * Regression tests for the fetch→local merge in `fetchTasks`.
 *
 * The merge protects optimistic UI state from a race where a background
 * refresh lands while the DB hasn't yet committed the run row. Without this
 * guard, the Generate button visibly un-greys within ~100ms of the click
 * because `mapServerStatus` falls through to "draft" when `latest_run` is
 * null in the server response (image-v31 report).
 */

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as tasksApi from "../../api/tasks";
import type { ServerTask } from "../../api/types";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import { type Task, useTaskStore } from "../task-store";

// This file runs in its own CI process; install the storage its account-switch case uses.
const storage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
    clear: () => storage.clear(),
  },
});

let fetchSpy: ReturnType<typeof spyOn> | null = null;

function stubFetch(serverTasks: ServerTask[]): void {
  fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
    mock(async () => ({
      tasks: serverTasks,
      nextCursor: null,
      previewBackfillScheduled: 0,
    })) as unknown as typeof tasksApi.fetchTaskPage,
  );
}

function restoreFetch(): void {
  fetchSpy?.mockRestore();
  fetchSpy = null;
}

function makeServerTask(overrides: Partial<ServerTask> = {}): ServerTask {
  return {
    id: "task-1",
    title: "Test task",
    brief: "Build a landing page",
    status: "draft",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    artifactRunId: null,
    artifactPhase: null,
    commentRunId: null,
    creatorName: null,
    createdBy: null,
    hasVariations: false,
    hasMultiPage: false,
    latestRun: null,
    ...overrides,
  } as ServerTask;
}

function makeLocalTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-1",
    title: "Test task",
    brief: "Build a landing page",
    runId: null,
    artifactRunId: null,
    status: "draft",
    createdAt: new Date().toISOString(),
    artifactPhase: null,
    commentRunId: null,
    creatorName: null,
    createdBy: null,
    hasVariations: false,
    hasMultiPage: false,
    latestRunParentId: null,
    projectId: null,
    participants: [],
    ...overrides,
  };
}

describe("task-store fetchTasks merge — optimistic-flip race defense", () => {
  beforeEach(() => {
    useTaskStore.setState({
      tasks: [],
      generatingTasks: {},
      creatorFilter: "",
      allCreators: [],
      taskListMutationGeneration: 0,
      taskListMutations: {},
      pendingRemovalIds: {},
      removalStartedAfterFetch: {},
    });
  });
  afterEach(() => {
    restoreFetch();
    useTaskStore.setState({
      tasks: [],
      generatingTasks: {},
      creatorFilter: "",
      allCreators: [],
      taskListMutationGeneration: 0,
      taskListMutations: {},
      pendingRemovalIds: {},
      removalStartedAfterFetch: {},
    });
  });

  test("preserves local 'accepted' status when server returns 'draft' and task already has a runId", async () => {
    // Simulate the state right after handleGenerate's optimistic flip + server return:
    // runId set from the POST /agent response, status flipped past 'draft'.
    useTaskStore.setState({
      tasks: [
        {
          id: "task-1",
          title: null,
          brief: "Build a deck",
          runId: "run-xyz",
          artifactRunId: null,
          status: "accepted",
          createdAt: new Date().toISOString(),
          artifactPhase: null,
          commentRunId: null,
          creatorName: null,
          createdBy: null,
          hasVariations: false,
          hasMultiPage: false,
          latestRunParentId: null,
          projectId: null,
        },
      ],
      generatingTasks: {},
      creatorFilter: "",
      allCreators: [],
    });

    // Server hasn't caught up — latest_run is null, status falls through to "draft".
    stubFetch([makeServerTask({ latest_run: null, status: "draft" })]);

    await useTaskStore.getState().fetchTasks();

    const task = useTaskStore.getState().tasks.find((t) => t.id === "task-1");
    expect(task?.status).toBe("accepted");
    expect(task?.runId).toBe("run-xyz");
  });

  test("preserves local status when generatingTasks flag is set even without a runId", async () => {
    // This window is specifically the 30ms between beginGenerate and the
    // POST /agent response: runId is still null, but the in-flight flag proves
    // the user has clicked Generate and any "draft" from the server is stale.
    useTaskStore.setState({
      tasks: [
        {
          id: "task-1",
          title: null,
          brief: "Build a deck",
          runId: null,
          artifactRunId: null,
          status: "accepted",
          createdAt: new Date().toISOString(),
          artifactPhase: null,
          commentRunId: null,
          creatorName: null,
          createdBy: null,
          hasVariations: false,
          hasMultiPage: false,
          latestRunParentId: null,
          projectId: null,
        },
      ],
      generatingTasks: { "task-1": true },
      creatorFilter: "",
      allCreators: [],
    });

    stubFetch([makeServerTask({ latest_run: null, status: "draft" })]);

    await useTaskStore.getState().fetchTasks();

    const task = useTaskStore.getState().tasks.find((t) => t.id === "task-1");
    expect(task?.status).toBe("accepted");
  });

  test("accepts server-side status upgrade once the run is visible (no-op guard)", async () => {
    // Once the server catches up, the merge is a no-op: server says "running",
    // local says "accepted", server wins (upgrade, not clobber).
    useTaskStore.setState({
      tasks: [
        {
          id: "task-1",
          title: null,
          brief: "Build a deck",
          runId: "run-xyz",
          artifactRunId: null,
          status: "accepted",
          createdAt: new Date().toISOString(),
          artifactPhase: null,
          commentRunId: null,
          creatorName: null,
          createdBy: null,
          hasVariations: false,
          hasMultiPage: false,
          latestRunParentId: null,
          projectId: null,
        },
      ],
      generatingTasks: { "task-1": true },
      creatorFilter: "",
      allCreators: [],
    });

    stubFetch([
      makeServerTask({
        latestRun: {
          id: "run-xyz",
          status: "running",
          startedAt: new Date().toISOString(),
          endedAt: null,
          parentRunId: null,
        } as ServerTask["latestRun"],
      }),
    ]);

    await useTaskStore.getState().fetchTasks();

    const task = useTaskStore.getState().tasks.find((t) => t.id === "task-1");
    expect(task?.status).toBe("running");
  });

  test("reads existingTasks AFTER the server await — optimistic updates during the yield are seen", async () => {
    // Reproduces the exact race reported in image-v31: fetchTasks is triggered
    // at click time BEFORE handleGenerate runs, then yields at `await`. During
    // the yield, handleGenerate flips status to "accepted" and sets runId. If
    // the merge reads `existingTasks` from BEFORE the await, `prev` looks like
    // a plain draft and the server's stale "draft" wins. Reading AFTER the
    // await captures the synchronous optimistic writes.
    useTaskStore.setState({
      tasks: [
        {
          id: "task-1",
          title: null,
          brief: "Build a deck",
          runId: null,
          artifactRunId: null,
          status: "draft",
          createdAt: new Date().toISOString(),
          artifactPhase: null,
          commentRunId: null,
          creatorName: null,
          createdBy: null,
          hasVariations: false,
          hasMultiPage: false,
          latestRunParentId: null,
          projectId: null,
        },
      ],
      generatingTasks: {},
      creatorFilter: "",
      allCreators: [],
    });

    // Stub the fetch to simulate the yield — DURING the await we flip the
    // optimistic state, mimicking handleGenerate. If the merge reads
    // existingTasks post-await, it sees the optimistic write.
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(async () => {
        // simulate handleGenerate running during the yield
        const currentTask = useTaskStore.getState().tasks[0];
        if (!currentTask) throw new Error("expected optimistic task");
        useTaskStore.setState({
          tasks: [
            {
              ...currentTask,
              runId: "run-xyz",
              status: "accepted",
            },
          ],
          generatingTasks: { "task-1": true },
        });
        return {
          tasks: [makeServerTask({ latest_run: null, status: "draft" })],
          nextCursor: null,
          previewBackfillScheduled: 0,
        };
      }) as unknown as typeof tasksApi.fetchTaskPage,
    );

    await useTaskStore.getState().fetchTasks();

    const task = useTaskStore.getState().tasks.find((t) => t.id === "task-1");
    expect(task?.status).toBe("accepted");
    expect(task?.runId).toBe("run-xyz");
  });

  test("does NOT protect a truly-draft local task (no runId, no in-flight flag)", async () => {
    // A fresh task that was never clicked has no reason for the guard to fire.
    useTaskStore.setState({
      tasks: [
        {
          id: "task-1",
          title: null,
          brief: "Build a deck",
          runId: null,
          artifactRunId: null,
          status: "draft",
          createdAt: new Date().toISOString(),
          artifactPhase: null,
          commentRunId: null,
          creatorName: null,
          createdBy: null,
          hasVariations: false,
          hasMultiPage: false,
          latestRunParentId: null,
          projectId: null,
        },
      ],
      generatingTasks: {},
      creatorFilter: "",
      allCreators: [],
    });

    stubFetch([makeServerTask({ latest_run: null, status: "draft" })]);

    await useTaskStore.getState().fetchTasks();

    const task = useTaskStore.getState().tasks.find((t) => t.id === "task-1");
    expect(task?.status).toBe("draft");
  });

  test("runs exactly one delayed settle refetch when preview capture was scheduled", async () => {
    const originalWindow = globalThis.window;
    let callbacks = 0;
    let scheduledCallback: TimerHandler | null = null;
    (globalThis as unknown as { window: Pick<Window, "setTimeout"> }).window = {
      setTimeout: (callback: TimerHandler) => {
        callbacks += 1;
        scheduledCallback = callback;
        return 0;
      },
    };
    try {
      let requests = 0;
      fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
        mock(async () => {
          requests += 1;
          return { tasks: [], nextCursor: null, previewBackfillScheduled: 1 };
        }) as unknown as typeof tasksApi.fetchTaskPage,
      );
      await useTaskStore.getState().fetchTasks();
      expect(callbacks).toBe(1);
      if (typeof scheduledCallback === "function") scheduledCallback();
      expect(requests).toBe(2);
    } finally {
      (globalThis as unknown as { window: Window | undefined }).window = originalWindow;
    }
  });

  test("coalesces concurrent callers into one task-list request", async () => {
    let releaseRequest: (() => void) | null = null;
    const requestGate = new Promise<void>((resolve) => {
      releaseRequest = resolve;
    });
    let requests = 0;
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(async () => {
        requests += 1;
        await requestGate;
        return { tasks: [], nextCursor: null, previewBackfillScheduled: 0 };
      }) as unknown as typeof tasksApi.fetchTaskPage,
    );

    const first = useTaskStore.getState().fetchTasks();
    const second = useTaskStore.getState().fetchTasks();

    expect(second).toBe(first);
    expect(requests).toBe(1);
    releaseRequest?.();
    await Promise.all([first, second]);

    await useTaskStore.getState().fetchTasks();
    expect(requests).toBe(2);
  });

  test("does not restore account A tasks when its response lands after switching to account B", async () => {
    let releaseAccountA: (() => void) | null = null;
    const accountAGate = new Promise<void>((resolve) => {
      releaseAccountA = resolve;
    });
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "shared-token");
    globalThis.localStorage.setItem(STORAGE_KEYS.cachedUser, JSON.stringify({ id: "account-a" }));
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(async () => {
        await accountAGate;
        return {
          tasks: [makeServerTask({ id: "account-a-task" })],
          nextCursor: null,
          previewBackfillScheduled: 0,
        };
      }) as unknown as typeof tasksApi.fetchTaskPage,
    );

    try {
      const accountAFetch = useTaskStore.getState().fetchTasks();
      globalThis.localStorage.setItem(STORAGE_KEYS.cachedUser, JSON.stringify({ id: "account-b" }));
      useTaskStore.setState({ tasks: [makeLocalTask({ id: "account-b-task" })], loading: false });

      releaseAccountA?.();
      await accountAFetch;

      expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual(["account-b-task"]);
    } finally {
      globalThis.localStorage.removeItem(STORAGE_KEYS.authToken);
      globalThis.localStorage.removeItem(STORAGE_KEYS.cachedUser);
    }
  });
});

describe("task-store fetchTasks — in-flight archive guard", () => {
  beforeEach(() => {
    useTaskStore.setState({
      tasks: [],
      generatingTasks: {},
      pendingRemovalIds: {},
      creatorFilter: "",
      allCreators: [],
      taskListMutationGeneration: 0,
      taskListMutations: {},
    });
  });
  afterEach(() => {
    restoreFetch();
    useTaskStore.setState({
      tasks: [],
      generatingTasks: {},
      pendingRemovalIds: {},
      creatorFilter: "",
      allCreators: [],
      taskListMutationGeneration: 0,
      taskListMutations: {},
    });
  });

  test("a task-list response that started before the archive cannot reinstate the row", async () => {
    stubFetch([makeServerTask({ id: "task-1" })]);
    useTaskStore.getState().beginTaskRemoval("task-1");

    // A refresh that was already in flight when the archive committed.
    const inFlight = useTaskStore.getState().fetchTasks();
    // The archive path reconciles first, then lifts the guard.
    await useTaskStore.getState().fetchTasks();
    await inFlight;
    expect(useTaskStore.getState().tasks).toHaveLength(0);

    useTaskStore.getState().endTaskRemoval("task-1");
  });

  test("archive reconciliation joins an existing fetch without reinstating the row", async () => {
    let releaseStalePoll: (() => void) | null = null;
    const stalePollGate = new Promise<void>((resolve) => {
      releaseStalePoll = resolve;
    });
    let call = 0;
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(async () => {
        call += 1;
        if (call === 1) await stalePollGate;
        return { tasks: [makeServerTask({ id: "task-1" })], nextCursor: null, previewBackfillScheduled: 0 };
      }) as unknown as typeof tasksApi.fetchTaskPage,
    );

    const stalePoll = useTaskStore.getState().fetchTasks();
    useTaskStore.getState().beginTaskRemoval("task-1");
    const reconciliation = useTaskStore.getState().fetchTasks();
    expect(reconciliation).toBe(stalePoll);

    releaseStalePoll?.();
    await reconciliation;
    useTaskStore.getState().endTaskRemoval("task-1");
    expect(useTaskStore.getState().tasks).toHaveLength(0);
  });

  test("a poll landing mid-archive does not reinstate the row, and the guard lifts afterwards", async () => {
    stubFetch([makeServerTask({ id: "task-1" })]);

    useTaskStore.getState().beginTaskRemoval("task-1");
    expect(useTaskStore.getState().tasks).toHaveLength(0);

    // A refresh lands while the archive POST is still in flight, so the
    // server list still carries the chat.
    await useTaskStore.getState().fetchTasks();
    expect(useTaskStore.getState().tasks).toHaveLength(0);

    // Request failed: the guard lifts and the next refresh may show it again.
    useTaskStore.getState().endTaskRemoval("task-1");
    await useTaskStore.getState().fetchTasks();
    expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual(["task-1"]);
  });

  test("a failed archive restores the exact removed row before any refetch succeeds", () => {
    const first = makeLocalTask({ id: "task-1", title: "First" });
    const archived = makeLocalTask({ id: "task-2", title: "Archive me" });
    const third = makeLocalTask({ id: "task-3", title: "Third" });
    useTaskStore.setState({ tasks: [first, archived, third] });

    useTaskStore.getState().beginTaskRemoval(archived.id);
    expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual([first.id, third.id]);

    useTaskStore.getState().endTaskRemoval(archived.id, false);
    expect(useTaskStore.getState().tasks).toEqual([first, archived, third]);
    expect(useTaskStore.getState().taskListMutations[archived.id]).toBeUndefined();
    expect(useTaskStore.getState().pendingRemovalIds[archived.id]).toBeUndefined();
    expect(useTaskStore.getState().removalStartedAfterFetch[archived.id]).toBeUndefined();
  });

  test("a committed archive followed by Undo clears its tombstone before refetch", async () => {
    const archived = makeLocalTask({ id: "task-1", title: "Bring me back" });
    useTaskStore.setState({ tasks: [archived] });

    useTaskStore.getState().beginTaskRemoval(archived.id);
    useTaskStore.getState().endTaskRemoval(archived.id, true);
    expect(useTaskStore.getState().taskListMutations[archived.id]).toMatchObject({
      kind: "delete",
      phase: "committed",
    });

    // This is the store boundary called after the unarchive request succeeds.
    // It must retire the committed archive tombstone before the authoritative
    // task-list response is reconciled, or that response would hide the row.
    useTaskStore.getState().endTaskRemoval(archived.id, false);
    expect(useTaskStore.getState().taskListMutations[archived.id]).toBeUndefined();

    stubFetch([makeServerTask({ id: archived.id, title: archived.title })]);
    await useTaskStore.getState().fetchTasks();

    expect(useTaskStore.getState().tasks.map(({ id, title }) => ({ id, title }))).toEqual([
      { id: archived.id, title: archived.title },
    ]);
  });
});

describe("task-store fetchTasks — causal list mutations", () => {
  beforeEach(() => {
    useTaskStore.setState({
      tasks: [],
      generatingTasks: {},
      pendingRemovalIds: {},
      removalStartedAfterFetch: {},
      creatorFilter: "",
      allCreators: [],
      taskListMutationGeneration: 0,
      taskListMutations: {},
    });
  });

  afterEach(() => {
    restoreFetch();
    useTaskStore.setState({
      tasks: [],
      generatingTasks: {},
      pendingRemovalIds: {},
      removalStartedAfterFetch: {},
      creatorFilter: "",
      allCreators: [],
      taskListMutationGeneration: 0,
      taskListMutations: {},
    });
  });

  for (const fetchFirst of [true, false]) {
    test(`keeps create, rename, and delete when ${fetchFirst ? "GET starts first" : "mutations finish first"}`, async () => {
      const staleUpdated = makeServerTask({ id: "updated", title: "Old name" });
      const staleDeleted = makeServerTask({ id: "deleted", title: "Delete me" });
      const created = makeServerTask({ id: "created", title: "Created" });
      useTaskStore.setState({
        tasks: [
          makeLocalTask({ id: "updated", title: "Old name" }),
          makeLocalTask({ id: "deleted", title: "Delete me" }),
        ],
      });

      let releaseFetch: (() => void) | null = null;
      const fetchGate = new Promise<void>((resolve) => {
        releaseFetch = resolve;
      });
      fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
        mock(async () => {
          if (fetchFirst) await fetchGate;
          return {
            tasks: [staleUpdated, staleDeleted],
            nextCursor: null,
            previewBackfillScheduled: 0,
          };
        }) as unknown as typeof tasksApi.fetchTaskPage,
      );
      const createSpy = spyOn(tasksApi, "createTask").mockImplementation(
        mock(async () => created) as unknown as typeof tasksApi.createTask,
      );
      const deleteSpy = spyOn(tasksApi, "deleteTask").mockImplementation(
        mock(async () => {}) as unknown as typeof tasksApi.deleteTask,
      );

      try {
        const pendingFetch = fetchFirst ? useTaskStore.getState().fetchTasks() : null;
        await useTaskStore.getState().createTask({ title: "Created" });
        useTaskStore.getState().updateTask("created", { status: "accepted", runId: "run-created" });
        useTaskStore.getState().updateTask("updated", { title: "New name" });
        await useTaskStore.getState().deleteTask("deleted");
        const fetch = pendingFetch ?? useTaskStore.getState().fetchTasks();
        releaseFetch?.();
        await fetch;

        expect(
          useTaskStore
            .getState()
            .tasks.map(({ id, title, status }) => ({ id, title, status }))
            .sort((a, b) => a.id.localeCompare(b.id)),
        ).toEqual([
          { id: "created", title: "Created", status: "accepted" },
          { id: "updated", title: "New name", status: "draft" },
        ]);
      } finally {
        createSpy.mockRestore();
        deleteSpy.mockRestore();
      }
    });
  }

  test("an older failed rename cannot overwrite a newer rename generation", () => {
    useTaskStore.setState({ tasks: [makeLocalTask({ id: "renamed", title: "Original" })] });

    const older = useTaskStore.getState().beginTaskRename("renamed", "Older request");
    const newer = useTaskStore.getState().beginTaskRename("renamed", "Newer request");
    if (!older || !newer) throw new Error("expected rename tokens");

    // The older network request fails after the newer request has already won.
    useTaskStore.getState().rollbackTaskRename(older);

    expect(useTaskStore.getState().tasks[0]?.title).toBe("Newer request");
    expect(useTaskStore.getState().taskListMutations.renamed?.generation).toBe(newer.generation);
  });
});
