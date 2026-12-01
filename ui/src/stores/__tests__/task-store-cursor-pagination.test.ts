/**
 * The shell's task cache reads one newest-first page per refresh. That page is
 * authoritative for the rows as new as its oldest one; older cached rows stay,
 * because they live on later pages that Recents walks on its own.
 */

import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as tasksApi from "../../api/tasks";
import type { ServerTask } from "../../api/types";
import { serverTaskToTask } from "../../lib/server-task-to-task";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import { useInboxReadStore } from "../inbox-read-store";
import {
  claimTaskFetchSequence,
  PROJECT_TASKS_PAGE_SIZE,
  restoreUnarchivedTask,
  snapshotTaskForUndo,
  TASK_CACHE_PAGE_SIZE,
  type Task,
  useTaskStore,
} from "../task-store";

let fetchSpy: ReturnType<typeof spyOn> | null = null;

function makeServerTask(id: string, readActivityAt?: string): ServerTask {
  return {
    id,
    title: `Chat ${id}`,
    brief: "Build a landing page",
    status: "draft",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    readActivityAt,
  } as unknown as ServerTask;
}

/** One page per cursor step, mirroring the route's `nextCursor` contract. */
function stubPages(pages: Array<{ tasks: ServerTask[]; nextCursor: string | null }>): string[] {
  const requestedCursors: string[] = [];
  let call = 0;
  fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
    mock(async (options?: unknown) => {
      const cursor = (options as { cursor?: string } | undefined)?.cursor;
      requestedCursors.push(cursor ?? "(none)");
      const page = pages[Math.min(call, pages.length - 1)];
      call += 1;
      return { tasks: page.tasks, nextCursor: page.nextCursor, previewBackfillScheduled: 0 };
    }) as unknown as typeof tasksApi.fetchTaskPage,
  );
  return requestedCursors;
}

afterEach(() => {
  fetchSpy?.mockRestore();
  fetchSpy = null;
  useTaskStore.setState({ tasks: [], creatorFilter: "" });
  useInboxReadStore.setState({ readAt: {}, pending: {} });
});

describe("Recents cursor pagination", () => {
  test("a Recents page request does not cancel the shell's authoritative cache walk", async () => {
    let resolvePage!: (page: Awaited<ReturnType<typeof tasksApi.fetchTaskPage>>) => void;
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(
        () =>
          new Promise((resolve) => {
            resolvePage = resolve;
          }),
      ) as unknown as typeof tasksApi.fetchTaskPage,
    );

    const authoritativeFetch = useTaskStore.getState().fetchTasks();
    expect(useTaskStore.getState().loading).toBe(true);

    const recentsSequence = claimTaskFetchSequence();
    useTaskStore.getState().ingestTaskPage([serverTaskToTask(makeServerTask("recent-page"))], recentsSequence);
    resolvePage({
      tasks: [makeServerTask("full-cache"), makeServerTask("recent-page")],
      nextCursor: null,
      previewBackfillScheduled: 0,
    });
    await authoritativeFetch;

    expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual(["full-cache", "recent-page"]);
    expect(useTaskStore.getState().loading).toBe(false);
  });

  test("an old Recents page cannot restore a deletion acknowledged by the authoritative cache walk", async () => {
    const deletedTask = serverTaskToTask(makeServerTask("deleted"));
    useTaskStore.setState({ tasks: [deletedTask] });
    const recentsSequence = claimTaskFetchSequence();

    useTaskStore.getState().beginTaskRemoval(deletedTask.id);
    useTaskStore.getState().endTaskRemoval(deletedTask.id, true);
    stubPages([{ tasks: [], nextCursor: null }]);
    await useTaskStore.getState().fetchTasks();

    useTaskStore.getState().ingestTaskPage([deletedTask], recentsSequence);

    expect(useTaskStore.getState().tasks).toEqual([]);
  });

  test("reads one page per refresh, however much history is behind it", async () => {
    const limits: Array<number | undefined> = [];
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(async (options?: unknown) => {
        limits.push((options as { limit?: number } | undefined)?.limit);
        return { tasks: [makeServerTask("newest")], nextCursor: "cursor-2", previewBackfillScheduled: 0 };
      }) as unknown as typeof tasksApi.fetchTaskPage,
    );

    await useTaskStore.getState().fetchTasks();

    expect(limits).toEqual([TASK_CACHE_PAGE_SIZE]);
    expect(useTaskStore.getState().error).toBeNull();
  });

  test("keeps cached chats older than the page, drops newer ones the page no longer lists", async () => {
    const at = (iso: string) => ({ lastActivityAt: iso, createdAt: iso });
    useTaskStore.setState({
      tasks: [
        { ...serverTaskToTask(makeServerTask("archived-elsewhere")), ...at("2026-10-08T12:00:00.000Z") },
        { ...serverTaskToTask(makeServerTask("older-history")), ...at("2026-10-01T12:00:00.000Z") },
      ] as Task[],
    });
    stubPages([
      {
        tasks: [{ ...makeServerTask("newest"), lastActivityAt: "2026-10-08T10:00:00.000Z" } as ServerTask],
        nextCursor: "cursor-2",
      },
    ]);

    await useTaskStore.getState().fetchTasks();

    expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual(["newest", "older-history"]);
  });

  test("a project refresh reads that project's newest page once, however many screens ask", async () => {
    const requests: unknown[] = [];
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(async (options?: unknown) => {
        requests.push(options);
        return {
          tasks: [{ ...makeServerTask("in-project"), projectId: "p1" } as ServerTask],
          nextCursor: null,
          previewBackfillScheduled: 0,
        };
      }) as unknown as typeof tasksApi.fetchTaskPage,
    );
    useTaskStore.setState({ tasks: [{ ...serverTaskToTask(makeServerTask("elsewhere")), projectId: "p2" }] });

    await Promise.all([
      useTaskStore.getState().fetchProjectTasks("p1"),
      useTaskStore.getState().fetchProjectTasks("p1"),
    ]);

    expect(requests).toEqual([{ project: "p1", limit: PROJECT_TASKS_PAGE_SIZE }]);
    expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual(["elsewhere", "in-project"]);
  });

  test("the rail's own-chats refresh asks for the user's newest few and leaves teammates' rows alone", async () => {
    const requests: unknown[] = [];
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(async (options?: unknown) => {
        requests.push(options);
        return {
          tasks: [{ ...makeServerTask("mine-new"), createdBy: "me" } as ServerTask],
          nextCursor: null,
          previewBackfillScheduled: 0,
        };
      }) as unknown as typeof tasksApi.fetchTaskPage,
    );
    useTaskStore.setState({
      tasks: [
        { ...serverTaskToTask(makeServerTask("teammate")), createdBy: "them" },
        { ...serverTaskToTask(makeServerTask("mine-archived-elsewhere")), createdBy: "me" },
      ],
    });

    await useTaskStore.getState().fetchOwnRecentTasks("me", 12);

    expect(requests).toEqual([{ scope: "mine", limit: 12 }]);
    expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual(["teammate", "mine-new"]);
  });

  test("the rail's refresh treats a followed teammate chat as in scope", async () => {
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(async () => ({
        tasks: [{ ...makeServerTask("tagged-me"), createdBy: "them", notificationFollowing: true } as ServerTask],
        nextCursor: null,
        previewBackfillScheduled: 0,
      })) as unknown as typeof tasksApi.fetchTaskPage,
    );
    useTaskStore.setState({
      tasks: [
        { ...serverTaskToTask(makeServerTask("teammate")), createdBy: "them" },
        { ...serverTaskToTask(makeServerTask("unfollowed-since")), createdBy: "them", notificationFollowing: true },
      ],
    });

    await useTaskStore.getState().fetchOwnRecentTasks("me", 12);

    // A followed row the full scope no longer lists is dropped; an unrelated teammate row stays.
    expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual(["teammate", "tagged-me"]);
  });

  test("a project refresh that left for one account neither fills nor serves the next account", async () => {
    const storage = new Map<string, string>([[STORAGE_KEYS.authToken, "token-a"]]);
    const realStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    });
    try {
      const releases: Array<() => void> = [];
      const answers = ["a-private", "b-own"];
      fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
        mock(async () => {
          const id = answers.shift() ?? "extra";
          await new Promise<void>((resolve) => releases.push(resolve));
          return {
            tasks: [{ ...makeServerTask(id), projectId: "p1" } as ServerTask],
            nextCursor: null,
            previewBackfillScheduled: 0,
          };
        }) as unknown as typeof tasksApi.fetchTaskPage,
      );

      const accountA = useTaskStore.getState().fetchProjectTasks("p1");
      // Account A signs out and account B signs in while A's request is open.
      storage.set(STORAGE_KEYS.authToken, "token-b");
      useTaskStore.setState({ tasks: [] });
      const accountB = useTaskStore.getState().fetchProjectTasks("p1");
      for (const release of releases.splice(0)) release();
      await Promise.all([accountA, accountB]);

      expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual(["b-own"]);
    } finally {
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: realStorage });
    }
  });

  test("an Undo that resolves after the account changed restores nothing into the new account", () => {
    const storage = new Map<string, string>([[STORAGE_KEYS.authToken, "token-a"]]);
    const realStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    });
    try {
      useTaskStore.setState({ tasks: [serverTaskToTask(makeServerTask("a-private"))] });
      const snapshot = snapshotTaskForUndo("a-private");
      useTaskStore.getState().beginTaskRemoval("a-private");
      useTaskStore.getState().endTaskRemoval("a-private", true);

      storage.set(STORAGE_KEYS.authToken, "token-b");
      useTaskStore.setState({ tasks: [] });
      restoreUnarchivedTask(snapshot);

      expect(useTaskStore.getState().tasks).toEqual([]);
    } finally {
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: realStorage });
    }
  });

  test("archive then Undo puts the row back without any list request", () => {
    const row = serverTaskToTask(makeServerTask("archived"));
    useTaskStore.setState({ tasks: [row] });
    const requested = stubPages([{ tasks: [], nextCursor: null }]);

    const snapshot = snapshotTaskForUndo("archived");
    useTaskStore.getState().beginTaskRemoval("archived");
    useTaskStore.getState().endTaskRemoval("archived", true);
    expect(useTaskStore.getState().tasks).toEqual([]);

    restoreUnarchivedTask(snapshot);

    expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual(["archived"]);
    expect(requested).toEqual([]);
  });

  test("a list response that left before the archive committed cannot bring the row back", async () => {
    const row = serverTaskToTask(makeServerTask("archived"));
    useTaskStore.setState({ tasks: [row] });
    let release!: () => void;
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { tasks: [makeServerTask("archived")], nextCursor: null, previewBackfillScheduled: 0 };
      }) as unknown as typeof tasksApi.fetchTaskPage,
    );

    const refresh = useTaskStore.getState().fetchTasks();
    useTaskStore.getState().beginTaskRemoval("archived");
    useTaskStore.getState().endTaskRemoval("archived", true);
    release();
    await refresh;

    expect(useTaskStore.getState().tasks).toEqual([]);
  });

  test("a refresh that brings nothing new keeps every row and the list itself", async () => {
    const page = [makeServerTask("a"), makeServerTask("b")];
    stubPages([{ tasks: page, nextCursor: null }]);
    await useTaskStore.getState().fetchTasks();
    const before = useTaskStore.getState().tasks;

    stubPages([{ tasks: page, nextCursor: null }]);
    await useTaskStore.getState().fetchTasks();

    expect(useTaskStore.getState().tasks).toBe(before);
  });

  test("a refresh that changes one chat replaces only that row", async () => {
    const a = makeServerTask("a");
    const b = makeServerTask("b");
    stubPages([{ tasks: [a, b], nextCursor: null }]);
    await useTaskStore.getState().fetchTasks();
    const [beforeA, beforeB] = useTaskStore.getState().tasks;

    stubPages([{ tasks: [{ ...a, title: "Renamed" } as ServerTask, { ...b } as ServerTask], nextCursor: null }]);
    await useTaskStore.getState().fetchTasks();

    const [afterA, afterB] = useTaskStore.getState().tasks;
    expect(afterA).not.toBe(beforeA);
    expect(afterA?.title).toBe("Renamed");
    expect(afterB).toBe(beforeB);
  });

  test("a page with nothing behind it is the whole list", async () => {
    useTaskStore.setState({
      tasks: [{ ...serverTaskToTask(makeServerTask("deleted")), lastActivityAt: "2020-01-01T00:00:00.000Z" }],
    });
    stubPages([{ tasks: [makeServerTask("only")], nextCursor: null }]);

    await useTaskStore.getState().fetchTasks();

    expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual(["only"]);
  });

  test("does not let an overtaken fetch repaint the list", async () => {
    // Walking the cursor chain costs one round trip per page, so a fetch over a
    // long history can finish after a newer one. Fetches for different filters
    // have distinct in-flight identities and really do run concurrently, so the
    // slow one could commit rows from a filter the user already left while the
    // UI still names the new one.
    let releaseSlow: (() => void) | null = null;
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(async (options?: unknown) => {
        const creator = (options as { creator?: string } | undefined)?.creator;
        if (creator === "filter-a") {
          await new Promise<void>((release) => {
            releaseSlow = release;
          });
          return { tasks: [makeServerTask("from-filter-a")], nextCursor: null, previewBackfillScheduled: 0 };
        }
        return { tasks: [makeServerTask("from-filter-b")], nextCursor: null, previewBackfillScheduled: 0 };
      }) as unknown as typeof tasksApi.fetchTaskPage,
    );

    useTaskStore.getState().setCreatorFilter("filter-a");
    const slow = useTaskStore.getState().fetchTasks();
    useTaskStore.getState().setCreatorFilter("filter-b");
    await useTaskStore.getState().fetchTasks();
    releaseSlow?.();
    await slow;

    expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual(["from-filter-b"]);
  });

  test("does not let an overtaken fetch failure replace the current filter state", async () => {
    let rejectSlow: ((error: Error) => void) | null = null;
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(async (options?: unknown) => {
        const creator = (options as { creator?: string } | undefined)?.creator;
        if (creator === "filter-a") {
          return await new Promise<never>((_resolve, reject) => {
            rejectSlow = reject;
          });
        }
        return { tasks: [makeServerTask("from-filter-b")], nextCursor: null, previewBackfillScheduled: 0 };
      }) as unknown as typeof tasksApi.fetchTaskPage,
    );

    useTaskStore.getState().setCreatorFilter("filter-a");
    const slow = useTaskStore.getState().fetchTasks();
    useTaskStore.getState().setCreatorFilter("filter-b");
    await useTaskStore.getState().fetchTasks();
    rejectSlow?.(new Error("filter-a failed"));
    await slow;

    expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual(["from-filter-b"]);
    expect(useTaskStore.getState().error).toBeNull();
    expect(useTaskStore.getState().loading).toBeFalse();
  });

  test("keeps loading while the current filter is still pending", async () => {
    let releaseCurrent: (() => void) | null = null;
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(async (options?: unknown) => {
        const creator = (options as { creator?: string } | undefined)?.creator;
        if (creator === "filter-b") {
          await new Promise<void>((release) => {
            releaseCurrent = release;
          });
        }
        return {
          tasks: [makeServerTask(creator === "filter-a" ? "from-filter-a" : "from-filter-b")],
          nextCursor: null,
          previewBackfillScheduled: 0,
        };
      }) as unknown as typeof tasksApi.fetchTaskPage,
    );

    useTaskStore.getState().setCreatorFilter("filter-a");
    const overtaken = useTaskStore.getState().fetchTasks();
    useTaskStore.getState().setCreatorFilter("filter-b");
    const current = useTaskStore.getState().fetchTasks();
    await overtaken;

    expect(useTaskStore.getState().tasks).toEqual([]);
    expect(useTaskStore.getState().loading).toBeTrue();

    releaseCurrent?.();
    await current;

    expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual(["from-filter-b"]);
    expect(useTaskStore.getState().loading).toBeFalse();
  });

  test("does not let an overtaken fetch hydrate read receipts", async () => {
    let releaseCurrent: (() => void) | null = null;
    const staleReadAt = "2026-08-29T12:00:00.000Z";
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(async (options?: unknown) => {
        const creator = (options as { creator?: string } | undefined)?.creator;
        if (creator === "filter-b") {
          await new Promise<void>((release) => {
            releaseCurrent = release;
          });
        }
        return {
          tasks: [
            creator === "filter-a" ? makeServerTask("from-filter-a", staleReadAt) : makeServerTask("from-filter-b"),
          ],
          nextCursor: null,
          previewBackfillScheduled: 0,
        };
      }) as unknown as typeof tasksApi.fetchTaskPage,
    );

    useTaskStore.getState().setCreatorFilter("filter-a");
    const overtaken = useTaskStore.getState().fetchTasks();
    useTaskStore.getState().setCreatorFilter("filter-b");
    const current = useTaskStore.getState().fetchTasks();
    await overtaken;

    expect(useInboxReadStore.getState().readAt["from-filter-a"]).toBeUndefined();

    releaseCurrent?.();
    await current;
  });

  test("re-fetches a filter the user returns to while its earlier request is still in flight", async () => {
    // Switching away invalidates the first filter-a request by sequence. Returning
    // to filter-a must not coalesce onto that dead request: it would resolve without
    // settling anything, leaving filter-b's chats on screen under filter-a.
    let releaseFirstA: (() => void) | null = null;
    let filterACalls = 0;
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(async (options?: unknown) => {
        const creator = (options as { creator?: string } | undefined)?.creator;
        if (creator === "filter-a") {
          filterACalls += 1;
          if (filterACalls === 1) {
            await new Promise<void>((release) => {
              releaseFirstA = release;
            });
            return { tasks: [makeServerTask("stale-filter-a")], nextCursor: null, previewBackfillScheduled: 0 };
          }
          return { tasks: [makeServerTask("fresh-filter-a")], nextCursor: null, previewBackfillScheduled: 0 };
        }
        return { tasks: [makeServerTask("from-filter-b")], nextCursor: null, previewBackfillScheduled: 0 };
      }) as unknown as typeof tasksApi.fetchTaskPage,
    );

    useTaskStore.getState().setCreatorFilter("filter-a");
    const abandoned = useTaskStore.getState().fetchTasks();

    useTaskStore.getState().setCreatorFilter("filter-b");
    await useTaskStore.getState().fetchTasks();
    expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual(["from-filter-b"]);

    useTaskStore.getState().setCreatorFilter("filter-a");
    await useTaskStore.getState().fetchTasks();

    expect(filterACalls).toBe(2);
    expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual(["fresh-filter-a"]);
    expect(useTaskStore.getState().loading).toBeFalse();

    releaseFirstA?.();
    await abandoned;
    expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual(["fresh-filter-a"]);
  });

  test("stops at the first page when the server offers no cursor", async () => {
    const requested = stubPages([{ tasks: [makeServerTask("only")], nextCursor: null }]);

    await useTaskStore.getState().fetchTasks();

    expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual(["only"]);
    expect(requested).toEqual(["(none)"]);
  });
});
