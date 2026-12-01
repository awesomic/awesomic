/**
 * Opening Recents with years of history used to wait for the shared store to
 * walk every cursor page. These drive the hook the page actually uses, so they
 * cover what the user experiences: the newest chats arrive on their own, older
 * ones follow on scroll, a return visit paints instantly from cache, and a row
 * the user can see stays renameable, archivable and live — which depends on
 * every fetched page reaching the global store, because that is where those
 * actions look a row up.
 */

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
const g = globalThis as unknown as Record<string, unknown>;
g.window = dom.window;
g.document = dom.document;
g.navigator = dom.window.navigator;
g.IS_REACT_ACT_ENVIRONMENT = true;

import * as tasksApi from "../../api/tasks";
import type { ServerTask } from "../../api/types";
import { resetLiveAuthenticatedState } from "../../stores/authenticated-state-registry";
import { type Task, useTaskStore } from "../../stores/task-store";
import { RECENTS_PAGE_SIZE, type RecentsTaskPages, useRecentsTaskPages } from "../use-recents-task-pages";

let fetchSpy: ReturnType<typeof spyOn> | null = null;
let root: Root | null = null;
let container: HTMLElement | null = null;

function makeServerTask(id: string): ServerTask {
  return {
    id,
    title: `Chat ${id}`,
    brief: "Build a landing page",
    status: "draft",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as unknown as ServerTask;
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "cached",
    title: null,
    brief: "Cached chat",
    runId: null,
    artifactRunId: null,
    status: "draft",
    createdAt: new Date("2026-04-21T00:00:00Z").toISOString(),
    lastActivityAt: new Date("2026-04-21T00:00:00Z").toISOString(),
    artifactPhase: null,
    commentRunId: null,
    creatorName: null,
    createdBy: null,
    hasVariations: false,
    hasMultiPage: false,
    latestRunParentId: null,
    projectId: null,
    ...overrides,
  } as Task;
}

interface RecordedRequest {
  cursor: string | null;
  limit: number | undefined;
  creator?: string | null;
  search?: string | null;
}

/** Serves one page per call and records exactly what each request asked for. */
function stubPages(pages: Array<{ tasks: ServerTask[]; nextCursor: string | null }>): RecordedRequest[] {
  const requests: RecordedRequest[] = [];
  let call = 0;
  fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
    mock(async (options?: unknown) => {
      const opts = options as { cursor?: string; limit?: number; creator?: string; search?: string } | undefined;
      requests.push({
        cursor: opts?.cursor ?? null,
        limit: opts?.limit,
        creator: opts?.creator ?? null,
        ...(opts?.search ? { search: opts.search } : {}),
      });
      const page = pages[Math.min(call, pages.length - 1)];
      call += 1;
      return { tasks: page.tasks, nextCursor: page.nextCursor, previewBackfillScheduled: 0 };
    }) as unknown as typeof tasksApi.fetchTaskPage,
  );
  return requests;
}

function stubRejection(): RecordedRequest[] {
  const requests: RecordedRequest[] = [];
  fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
    mock(async (options?: unknown) => {
      const opts = options as { cursor?: string; limit?: number } | undefined;
      requests.push({ cursor: opts?.cursor ?? null, limit: opts?.limit });
      throw new Error("network down");
    }) as unknown as typeof tasksApi.fetchTaskPage,
  );
  return requests;
}

function resetStore(tasks: Task[] = []) {
  useTaskStore.setState({
    tasks,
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
}

/** Mounts the hook for real and exposes its latest return value. */
async function renderHook(): Promise<() => RecentsTaskPages> {
  const seen: { current: RecentsTaskPages | null } = { current: null };
  function Probe() {
    seen.current = useRecentsTaskPages();
    return null;
  }
  container = dom.document.getElementById("root") as unknown as HTMLElement;
  await act(async () => {
    root = createRoot(container as Element);
    root.render(<Probe />);
  });
  return () => {
    if (!seen.current) throw new Error("hook never rendered");
    return seen.current;
  };
}

beforeEach(() => {
  // Lists remembered across visits belong to one sign-in; retiring it keeps
  // one test's scrolled pages out of the next.
  resetLiveAuthenticatedState();
  resetStore();
});

afterEach(async () => {
  if (root) {
    const local = root;
    await act(async () => {
      local.unmount();
    });
    root = null;
  }
  fetchSpy?.mockRestore();
  fetchSpy = null;
  resetStore();
});

describe("Recents own pagination — what the user gets", () => {
  test("shows the newest chats after one bounded request, not the whole history", async () => {
    const requests = stubPages([
      { tasks: [makeServerTask("chat-1"), makeServerTask("chat-2")], nextCursor: "cursor-2" },
      { tasks: [makeServerTask("chat-3")], nextCursor: null },
    ]);

    const hook = await renderHook();

    expect(requests).toHaveLength(1);
    expect(requests[0]?.limit).toBe(RECENTS_PAGE_SIZE);
    expect(requests[0]?.cursor).toBeNull();
    expect(hook().pageTasks.map((t) => t.id)).toEqual(["chat-1", "chat-2"]);
    expect(hook().loading).toBeFalse();
    expect(hook().hasMore).toBeTrue();
  });

  test("a return visit paints the cached chats instead of a skeleton", async () => {
    resetStore([makeTask({ id: "cached-1" }), makeTask({ id: "cached-2" })]);
    let resolvePage!: (page: Awaited<ReturnType<typeof tasksApi.fetchTaskPage>>) => void;
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(
        () =>
          new Promise((resolve) => {
            resolvePage = resolve;
          }),
      ) as unknown as typeof tasksApi.fetchTaskPage,
    );

    const seen: { current: RecentsTaskPages | null } = { current: null };
    function Probe() {
      const value = useRecentsTaskPages();
      seen.current = value;
      return null;
    }
    container = dom.document.getElementById("root") as unknown as HTMLElement;
    await act(async () => {
      root = createRoot(container as Element);
      root.render(<Probe />);
    });

    // The network request is deliberately still pending: cached rows must stay
    // visible throughout revalidation, not only during the first render.
    expect(seen.current?.pageTasks.map((t) => t.id)).toEqual(["cached-1", "cached-2"]);
    expect(seen.current?.loading).toBeFalse();

    await act(async () => {
      resolvePage({
        tasks: [makeServerTask("chat-1")],
        nextCursor: null,
        previewBackfillScheduled: 0,
      });
    });

    // The network answer then replaces the warm rows.
    expect(seen.current?.pageTasks.map((t) => t.id)).toEqual(["chat-1"]);
  });

  test("scrolling for more asks once with the current cursor and keeps the rows on screen", async () => {
    const requests = stubPages([
      { tasks: [makeServerTask("chat-1")], nextCursor: "cursor-2" },
      { tasks: [makeServerTask("chat-2")], nextCursor: null },
    ]);
    const hook = await renderHook();

    await act(async () => {
      hook().loadMore();
    });

    expect(requests).toHaveLength(2);
    expect(requests[1]?.cursor).toBe("cursor-2");
    expect(hook().pageTasks.map((t) => t.id)).toEqual(["chat-1", "chat-2"]);
    expect(hook().hasMore).toBeFalse();
  });

  test("a chat repeated across two pages is listed once and does not jump", async () => {
    stubPages([
      { tasks: [makeServerTask("chat-1"), makeServerTask("chat-2")], nextCursor: "cursor-2" },
      { tasks: [makeServerTask("chat-2"), makeServerTask("chat-3")], nextCursor: null },
    ]);
    const hook = await renderHook();

    await act(async () => {
      hook().loadMore();
    });

    expect(hook().pageTasks.map((t) => t.id)).toEqual(["chat-1", "chat-2", "chat-3"]);
  });

  test("two scrolls at once still send a single request", async () => {
    const requests = stubPages([
      { tasks: [makeServerTask("chat-1")], nextCursor: "cursor-2" },
      { tasks: [makeServerTask("chat-2")], nextCursor: "cursor-3" },
    ]);
    const hook = await renderHook();

    await act(async () => {
      hook().loadMore();
      hook().loadMore();
    });

    expect(requests).toHaveLength(2);
  });

  test("every chat the user can see is renameable, because each page reached the store", async () => {
    stubPages([
      { tasks: [makeServerTask("chat-1")], nextCursor: "cursor-2" },
      { tasks: [makeServerTask("chat-2")], nextCursor: null },
    ]);
    const hook = await renderHook();
    await act(async () => {
      hook().loadMore();
    });

    // Without the per-page ingest these return null and the rename silently
    // no-ops with no error shown to the user.
    expect(useTaskStore.getState().beginTaskRename("chat-1", "Renamed 1")).not.toBeNull();
    expect(useTaskStore.getState().beginTaskRename("chat-2", "Renamed 2")).not.toBeNull();
  });

  test("a chat from a later page still receives its live status", async () => {
    stubPages([
      { tasks: [makeServerTask("chat-1")], nextCursor: "cursor-2" },
      { tasks: [makeServerTask("chat-2")], nextCursor: null },
    ]);
    const hook = await renderHook();
    await act(async () => {
      hook().loadMore();
    });

    useTaskStore.getState().updateTask("chat-2", { sessionStatus: "running" });

    expect(useTaskStore.getState().tasks.find((t) => t.id === "chat-2")?.sessionStatus).toBe("running");
  });

  test("a failed page keeps the chats already on screen and offers a retry", async () => {
    stubPages([{ tasks: [makeServerTask("chat-1")], nextCursor: "cursor-2" }]);
    const hook = await renderHook();
    fetchSpy?.mockRestore();
    const retryRequests = stubRejection();

    await act(async () => {
      hook().loadMore();
    });

    expect(hook().error).toBe("network down");
    expect(hook().pageTasks.map((t) => t.id)).toEqual(["chat-1"]);

    // Retry re-requests the same cursor: no page can be skipped by a failure.
    await act(async () => {
      hook().retry();
    });
    expect(retryRequests.map((r) => r.cursor)).toEqual(["cursor-2", "cursor-2"]);
  });

  test("refuses a cursor that would loop instead of paging forever", async () => {
    stubPages([
      { tasks: [makeServerTask("chat-1")], nextCursor: "cursor-2" },
      { tasks: [makeServerTask("chat-2")], nextCursor: "cursor-2" },
    ]);
    const hook = await renderHook();

    await act(async () => {
      hook().loadMore();
    });

    expect(hook().error).toBe("Task list pagination cursor did not advance");
    expect(hook().pageTasks.map((t) => t.id)).toEqual(["chat-1"]);
  });

  test("the global cache keeps chats from every page, so project pages still see them", async () => {
    stubPages([
      { tasks: [makeServerTask("chat-1")], nextCursor: "cursor-2" },
      { tasks: [makeServerTask("chat-2")], nextCursor: null },
    ]);
    const hook = await renderHook();
    await act(async () => {
      hook().loadMore();
    });

    expect(useTaskStore.getState().tasks.map((t) => t.id)).toEqual(["chat-1", "chat-2"]);
  });
});

describe("Recents author filter — a busy team's chats never bury yours", () => {
  /** Mounts the hook with an author and lets the test switch it like the filter menu does. */
  async function renderFilteredHook(initial: string | null): Promise<{
    hook: () => RecentsTaskPages;
    renders: string[][];
    setCreator: (next: string | null) => Promise<void>;
  }> {
    const seen: { current: RecentsTaskPages | null } = { current: null };
    const renders: string[][] = [];
    function Probe({ creatorId }: { creatorId: string | null }) {
      const value = useRecentsTaskPages(creatorId);
      seen.current = value;
      // Committed frames only: a render React discards never reaches the screen.
      useLayoutEffect(() => {
        renders.push(value.pageTasks.map((t) => t.id));
      });
      return null;
    }
    container = dom.document.getElementById("root") as unknown as HTMLElement;
    await act(async () => {
      root = createRoot(container as Element);
      root.render(<Probe creatorId={initial} />);
    });
    return {
      hook: () => {
        if (!seen.current) throw new Error("hook never rendered");
        return seen.current;
      },
      renders,
      setCreator: async (next) => {
        await act(async () => {
          root?.render(<Probe creatorId={next} />);
        });
      },
    };
  }

  test("My chats asks the server for the user's own chats, so the first page is theirs", async () => {
    const requests = stubPages([{ tasks: [makeServerTask("mine-1")], nextCursor: "cursor-2" }]);

    const { hook } = await renderFilteredHook("user-me");

    expect(requests).toEqual([{ cursor: null, limit: RECENTS_PAGE_SIZE, creator: "user-me" }]);
    expect(hook().pageTasks.map((t) => t.id)).toEqual(["mine-1"]);
  });

  test("older pages keep the author, so scrolling never mixes teammates back in", async () => {
    const requests = stubPages([
      { tasks: [makeServerTask("mine-1")], nextCursor: "cursor-2" },
      { tasks: [makeServerTask("mine-2")], nextCursor: null },
    ]);
    const { hook } = await renderFilteredHook("user-me");

    await act(async () => {
      hook().loadMore();
    });

    expect(requests.map((r) => [r.cursor, r.creator])).toEqual([
      [null, "user-me"],
      ["cursor-2", "user-me"],
    ]);
  });

  test("the whole-team view sends no author", async () => {
    const requests = stubPages([{ tasks: [makeServerTask("chat-1")], nextCursor: null }]);

    await renderFilteredHook(null);

    expect(requests[0]?.creator).toBeNull();
  });

  test("switching the filter starts a fresh list and never shows the previous author's rows", async () => {
    resetStore([
      makeTask({ id: "cached-mine", createdBy: "user-me" }),
      makeTask({ id: "cached-teammate", createdBy: "user-teammate" }),
    ]);
    const requests = stubPages([
      { tasks: [makeServerTask("team-1"), makeServerTask("team-2")], nextCursor: "team-cursor" },
      { tasks: [makeServerTask("mine-1")], nextCursor: null },
    ]);
    const { hook, renders, setCreator } = await renderFilteredHook(null);
    expect(hook().hasMore).toBeTrue();
    const rendersBeforeSwitch = renders.length;

    await setCreator("user-me");

    // Every frame under the new filter shows the user's rows only: first the
    // cached one, then the server's answer — never a teammate's chat.
    expect(renders.slice(rendersBeforeSwitch).flat()).not.toContain("team-1");
    expect(renders.slice(rendersBeforeSwitch).flat()).not.toContain("cached-teammate");

    // The new query starts from the first page, not the team list's cursor.
    expect(requests.map((r) => [r.cursor, r.creator])).toEqual([
      [null, null],
      [null, "user-me"],
    ]);
    expect(hook().pageTasks.map((t) => t.id)).toEqual(["mine-1"]);
    expect(hook().hasMore).toBeFalse();
  });

  test("the previous author's answer arriving right after a switch never paints", async () => {
    let resolveTeamPage: ((page: tasksApi.FetchTasksPage) => void) | null = null;
    let call = 0;
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(() => {
        call += 1;
        if (call === 1) {
          return new Promise<tasksApi.FetchTasksPage>((resolve) => {
            resolveTeamPage = resolve;
          });
        }
        return new Promise<tasksApi.FetchTasksPage>(() => {});
      }) as unknown as typeof tasksApi.fetchTaskPage,
    );
    const renders: string[][] = [];
    function Probe({ creatorId }: { creatorId: string | null }) {
      const value = useRecentsTaskPages(creatorId);
      useLayoutEffect(() => {
        renders.push(value.pageTasks.map((t) => t.id));
        // The team answer lands after the switch commits but before the
        // passive effects run — the window a cleanup-only retirement misses.
        if (creatorId === "user-me" && resolveTeamPage) {
          const resolve = resolveTeamPage;
          resolveTeamPage = null;
          resolve({ tasks: [makeServerTask("team-1")], nextCursor: null, previewBackfillScheduled: 0 });
        }
      });
      return null;
    }
    container = dom.document.getElementById("root") as unknown as HTMLElement;
    await act(async () => {
      root = createRoot(container as Element);
      root.render(<Probe creatorId={null} />);
    });
    const rendersBeforeSwitch = renders.length;

    // Outside act on purpose: act flushes passive effects before any promise
    // continuation, which hides the window this test exists to cover. React's
    // own scheduler runs them in a later task, as in a browser.
    g.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      root?.render(<Probe creatorId="user-me" />);
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      g.IS_REACT_ACT_ENVIRONMENT = true;
    }

    expect(renders.length).toBeGreaterThan(rendersBeforeSwitch);
    expect(renders.slice(rendersBeforeSwitch).flat()).not.toContain("team-1");
  });

  test("a return visit under a filter paints only that author's cached chats", async () => {
    resetStore([
      makeTask({ id: "cached-mine", createdBy: "user-me" }),
      makeTask({ id: "cached-teammate", createdBy: "user-teammate" }),
    ]);
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(() => new Promise(() => {})) as unknown as typeof tasksApi.fetchTaskPage,
    );

    const { hook } = await renderFilteredHook("user-me");

    expect(hook().pageTasks.map((t) => t.id)).toEqual(["cached-mine"]);
    expect(hook().loading).toBeFalse();
  });
});

describe("Recents search — finds chats by title or anything said in them", () => {
  async function renderSearchHook(initial: string): Promise<{
    hook: () => RecentsTaskPages;
    renders: string[][];
    setSearch: (next: string) => Promise<void>;
  }> {
    const seen: { current: RecentsTaskPages | null } = { current: null };
    const renders: string[][] = [];
    function Probe({ search }: { search: string }) {
      const value = useRecentsTaskPages(null, search);
      seen.current = value;
      useLayoutEffect(() => {
        renders.push(value.pageTasks.map((t) => t.id));
      });
      return null;
    }
    container = dom.document.getElementById("root") as unknown as HTMLElement;
    await act(async () => {
      root = createRoot(container as Element);
      root.render(<Probe search={initial} />);
    });
    return {
      hook: () => {
        if (!seen.current) throw new Error("hook never rendered");
        return seen.current;
      },
      renders,
      setSearch: async (next) => {
        await act(async () => {
          root?.render(<Probe search={next} />);
        });
      },
    };
  }

  test("asks the server, because message text never reaches the client", async () => {
    const requests = stubPages([{ tasks: [makeServerTask("match-1")], nextCursor: "match-cursor" }]);

    const { hook } = await renderSearchHook("pricing page");
    await act(async () => {
      hook().loadMore();
    });

    expect(requests).toEqual([
      { cursor: null, limit: RECENTS_PAGE_SIZE, creator: null, search: "pricing page" },
      { cursor: "match-cursor", limit: RECENTS_PAGE_SIZE, creator: null, search: "pricing page" },
    ]);
    expect(hook().pageTasks.map((t) => t.id)).toEqual(["match-1"]);
  });

  test("starting a search never flashes the unfiltered list, and clearing it brings the list back", async () => {
    resetStore([makeTask({ id: "cached-chat" })]);
    stubPages([
      { tasks: [makeServerTask("all-1")], nextCursor: null },
      { tasks: [makeServerTask("match-1")], nextCursor: null },
      { tasks: [makeServerTask("all-1")], nextCursor: null },
    ]);
    const { hook, renders, setSearch } = await renderSearchHook("");
    const rendersBeforeSearch = renders.length;

    await setSearch("pricing");

    expect(renders.slice(rendersBeforeSearch).flat()).not.toContain("all-1");
    expect(renders.slice(rendersBeforeSearch).flat()).not.toContain("cached-chat");
    expect(hook().pageTasks.map((t) => t.id)).toEqual(["match-1"]);

    await setSearch("");

    expect(hook().pageTasks.map((t) => t.id)).toContain("all-1");
  });

  test("a live refresh in the desktop app re-reads the search, not the shell's unfiltered team page", async () => {
    const win = dom.window as unknown as Record<string, unknown>;
    win.todesktop = {};
    Object.defineProperty(dom.document, "visibilityState", { get: () => "visible", configurable: true });
    try {
      const requests = stubPages([
        { tasks: [makeServerTask("match-1")], nextCursor: null },
        { tasks: [makeServerTask("match-2"), makeServerTask("match-1")], nextCursor: null },
      ]);
      const { hook } = await renderSearchHook("pricing");

      await act(async () => {
        dom.window.dispatchEvent(new dom.window.Event("focus") as unknown as Event);
      });

      expect(requests).toEqual([
        { cursor: null, limit: RECENTS_PAGE_SIZE, creator: null, search: "pricing" },
        { cursor: null, limit: RECENTS_PAGE_SIZE, creator: null, search: "pricing" },
      ]);
      expect(hook().pageTasks.map((t) => t.id)).toEqual(["match-2", "match-1"]);
    } finally {
      delete win.todesktop;
    }
  });
});
