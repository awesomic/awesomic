/**
 * Coming back to Recents from a chat used to drop the list to one page, so
 * scroll restoration had to walk every older page again before it could reach
 * the chat the user had opened. These drive the real hook across two mounts
 * (leave Recents, come back) and cover what the user sees: every scrolled-in
 * page is back at once, only the newest page is asked for again, a live
 * refresh is what the next visit starts from, and a search keeps its own pages.
 */

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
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
import { useTaskStore } from "../../stores/task-store";
import { type RecentsTaskPages, useRecentsTaskPages } from "../use-recents-task-pages";

const T1 = "2026-10-09T10:00:00.000Z";
const T2 = "2026-10-09T09:00:00.000Z";
const T3 = "2026-10-09T08:00:00.000Z";
const T_NEW = "2026-10-09T11:00:00.000Z";

let fetchSpy: ReturnType<typeof spyOn> | null = null;
let root: Root | null = null;

function makeServerTask(id: string, lastActivityAt = T3): ServerTask {
  return {
    id,
    lastActivityAt,
    title: `Chat ${id}`,
    brief: "Build a landing page",
    status: "draft",
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: lastActivityAt,
  } as unknown as ServerTask;
}

interface RecordedRequest {
  cursor: string | null;
  search: string | null;
}

/** Serves one page per call and records what each request asked for. */
function stubPages(pages: Array<{ tasks: ServerTask[]; nextCursor: string | null }>): RecordedRequest[] {
  fetchSpy?.mockRestore();
  const requests: RecordedRequest[] = [];
  let call = 0;
  fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
    mock(async (options?: unknown) => {
      const opts = options as { cursor?: string; search?: string } | undefined;
      requests.push({ cursor: opts?.cursor ?? null, search: opts?.search ?? null });
      const page = pages[Math.min(call, pages.length - 1)];
      call += 1;
      return { tasks: page.tasks, nextCursor: page.nextCursor, previewBackfillScheduled: 0 };
    }) as unknown as typeof tasksApi.fetchTaskPage,
  );
  return requests;
}

/** The network never answers, so what shows is what the hook started from. */
function pendingForever() {
  fetchSpy?.mockRestore();
  fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
    mock(() => new Promise(() => {})) as unknown as typeof tasksApi.fetchTaskPage,
  );
}

function resetStore() {
  useTaskStore.setState({
    tasks: [],
    loading: false,
    error: null,
    taskListMutations: {},
    generatingTasks: {},
    pendingRemovalIds: {},
    removalStartedAfterFetch: {},
  });
}

/** Mounts the hook for real (a visit to Recents) and exposes its latest return value. */
async function renderHook(options: { creatorId?: string | null; search?: string } = {}) {
  const seen: { current: RecentsTaskPages | null } = { current: null };
  function Probe() {
    seen.current = useRecentsTaskPages(options.creatorId ?? null, options.search ?? "");
    return null;
  }
  await act(async () => {
    root = createRoot(dom.document.getElementById("root") as unknown as Element);
    root.render(<Probe />);
  });
  return () => {
    if (!seen.current) throw new Error("hook never rendered");
    return seen.current;
  };
}

/** Leaves Recents (opening a chat unmounts the page). */
async function leave() {
  const local = root;
  await act(async () => {
    local?.unmount();
  });
  root = null;
}

const ids = (hook: () => RecentsTaskPages) => hook().pageTasks.map((t) => t.id);

/** First visit: newest page, then one scroll's worth of older chats, then open a chat. */
async function visitAndScrollOnce() {
  stubPages([
    { tasks: [makeServerTask("chat-1", T1), makeServerTask("chat-2", T2)], nextCursor: "cursor-2" },
    { tasks: [makeServerTask("chat-3", T3)], nextCursor: "cursor-3" },
  ]);
  const hook = await renderHook();
  await act(async () => {
    hook().loadMore();
  });
  expect(ids(hook)).toEqual(["chat-1", "chat-2", "chat-3"]);
  await leave();
}

beforeEach(() => {
  // Lists remembered across visits belong to one sign-in; retiring it keeps
  // one test's scrolled pages out of the next.
  resetLiveAuthenticatedState();
  resetStore();
  Object.defineProperty(dom.document, "visibilityState", { get: () => "visible", configurable: true });
});

afterEach(async () => {
  await leave();
  fetchSpy?.mockRestore();
  fetchSpy = null;
  // Other hook tests share this process; leave no remembered list behind.
  resetLiveAuthenticatedState();
  resetStore();
});

describe("Recents across visits — coming back from a chat keeps your place", () => {
  test("every page scrolled in earlier is back at once, without a skeleton", async () => {
    await visitAndScrollOnce();
    pendingForever();

    const hook = await renderHook();

    expect(ids(hook)).toEqual(["chat-1", "chat-2", "chat-3"]);
    expect(hook().loading).toBeFalse();
    expect(hook().hasMore).toBeTrue();
  });

  test("only the newest page is asked for again, and scrolling continues where it stopped", async () => {
    await visitAndScrollOnce();
    const requests = stubPages([
      // A new chat arrived; chat-1 is unchanged, so the fresh page joins the old ones.
      { tasks: [makeServerTask("chat-new", T_NEW), makeServerTask("chat-1", T1)], nextCursor: "cursor-head" },
      { tasks: [makeServerTask("chat-4")], nextCursor: null },
    ]);

    const hook = await renderHook();

    expect(requests).toHaveLength(1);
    expect(requests[0]?.cursor).toBeNull();
    expect(ids(hook)).toEqual(["chat-new", "chat-1", "chat-2", "chat-3"]);

    await act(async () => {
      hook().loadMore();
    });

    expect(requests[1]?.cursor).toBe("cursor-3");
    expect(ids(hook)).toEqual(["chat-new", "chat-1", "chat-2", "chat-3", "chat-4"]);
  });

  test("a remembered chat newer than the fresh page's oldest row, but missing from it, is gone", async () => {
    await visitAndScrollOnce();
    // chat-2 (09:00) was archived elsewhere; chat-3 (08:00) is older than the
    // fresh page's oldest row (08:30), so it still lives on a later page.
    stubPages([
      {
        tasks: [makeServerTask("chat-1", T1), makeServerTask("chat-x", "2026-10-09T08:30:00.000Z")],
        nextCursor: "cursor-head",
      },
    ]);

    const hook = await renderHook();

    expect(ids(hook)).toEqual(["chat-1", "chat-x", "chat-3"]);
  });

  test("when more than a page of chats moved, the old pages give way instead of hiding chats", async () => {
    await visitAndScrollOnce();
    const requests = stubPages([
      {
        tasks: [makeServerTask("chat-a", T_NEW), makeServerTask("chat-1", "2026-10-09T10:30:00.000Z")],
        nextCursor: "cursor-fresh",
      },
      { tasks: [], nextCursor: null },
    ]);

    const hook = await renderHook();

    expect(ids(hook)).toEqual(["chat-a", "chat-1"]);
    await act(async () => {
      hook().loadMore();
    });
    expect(requests[1]?.cursor).toBe("cursor-fresh");
  });

  test("a fresh page that is the whole list replaces the remembered pages", async () => {
    await visitAndScrollOnce();
    stubPages([{ tasks: [makeServerTask("chat-1", T1)], nextCursor: null }]);

    const hook = await renderHook();

    expect(ids(hook)).toEqual(["chat-1"]);
    expect(hook().hasMore).toBeFalse();
  });

  test("a chat archived since the last visit does not come back from memory", async () => {
    await visitAndScrollOnce();
    useTaskStore.getState().beginTaskRemoval("chat-3");
    useTaskStore.getState().endTaskRemoval("chat-3", true);
    pendingForever();

    const hook = await renderHook();

    expect(ids(hook)).toEqual(["chat-1", "chat-2"]);
  });

  test("an archive the user undid keeps the chat in its place", async () => {
    await visitAndScrollOnce();
    useTaskStore.getState().beginTaskRemoval("chat-2");
    useTaskStore.getState().endTaskRemoval("chat-2", false);
    pendingForever();

    const hook = await renderHook();

    expect(ids(hook)).toEqual(["chat-1", "chat-2", "chat-3"]);
  });

  test("an older chat the shared cache no longer holds still comes back", async () => {
    await visitAndScrollOnce();
    // The store keeps only its newest pages; an older chat is absent, not gone.
    useTaskStore.setState((state) => ({ tasks: state.tasks.filter((task) => task.id !== "chat-3") }));
    pendingForever();

    const hook = await renderHook();

    expect(ids(hook)).toEqual(["chat-1", "chat-2", "chat-3"]);
  });

  test("another sign-in never sees the previous account's remembered chats", async () => {
    await visitAndScrollOnce();
    resetLiveAuthenticatedState();
    resetStore();
    pendingForever();

    const hook = await renderHook();

    expect(hook().pageTasks).toEqual([]);
    expect(hook().loading).toBeTrue();
  });

  test("a warm start from the cache alone is never remembered, so the next visit can still scroll", async () => {
    // Leaving before the first page lands: the cache rows on screen carry no cursor.
    useTaskStore.setState({
      tasks: [
        { ...makeServerTask("cached-1", T1), runId: null, artifactRunId: null } as never,
        { ...makeServerTask("cached-2", T2), runId: null, artifactRunId: null } as never,
      ],
    });
    pendingForever();
    await renderHook();
    await leave();
    const requests = stubPages([
      { tasks: [makeServerTask("cached-1", T1)], nextCursor: "cursor-2" },
      { tasks: [makeServerTask("chat-older")], nextCursor: null },
    ]);

    const hook = await renderHook();

    expect(ids(hook)).toEqual(["cached-1"]);
    expect(hook().hasMore).toBeTrue();
    await act(async () => {
      hook().loadMore();
    });
    expect(requests[1]?.cursor).toBe("cursor-2");
  });
});

describe("Recents across visits — the remembered list stays live", () => {
  test("a live refresh while on the page is what the next visit starts from", async () => {
    stubPages([
      { tasks: [makeServerTask("chat-1", T1), makeServerTask("chat-2", T2)], nextCursor: "cursor-2" },
      { tasks: [makeServerTask("chat-3", T3)], nextCursor: "cursor-3" },
    ]);
    const hook = await renderHook();
    await act(async () => {
      hook().loadMore();
    });

    // chat-2 gets a message and rises; returning to the tab re-reads the newest page.
    stubPages([{ tasks: [makeServerTask("chat-2", T_NEW), makeServerTask("chat-1", T1)], nextCursor: "cursor-head" }]);
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.Event("focus") as unknown as Event);
    });
    expect(ids(hook)).toEqual(["chat-2", "chat-1", "chat-3"]);
    await leave();
    pendingForever();

    const back = await renderHook();

    expect(ids(back)).toEqual(["chat-2", "chat-1", "chat-3"]);
    expect(back().hasMore).toBeTrue();
  });

  test("a live refresh that turns out to be the whole list leaves nothing to scroll to next visit", async () => {
    await visitAndScrollOnce();
    stubPages([{ tasks: [makeServerTask("chat-1", T1), makeServerTask("chat-2", T2)], nextCursor: "cursor-head" }]);
    const hook = await renderHook();
    stubPages([{ tasks: [makeServerTask("chat-1", T1)], nextCursor: null }]);
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.Event("focus") as unknown as Event);
    });
    expect(ids(hook)).toEqual(["chat-1"]);
    await leave();
    pendingForever();

    const back = await renderHook();

    expect(ids(back)).toEqual(["chat-1"]);
    expect(back().hasMore).toBeFalse();
  });
});

describe("Recents across visits — a search keeps its own pages", () => {
  test("a search and the plain list are remembered separately", async () => {
    stubPages([{ tasks: [makeServerTask("match-1", T1)], nextCursor: "match-cursor" }]);
    await renderHook({ search: "pricing" });
    await leave();
    stubPages([{ tasks: [makeServerTask("chat-1", T1)], nextCursor: "plain-cursor" }]);
    await renderHook();
    await leave();
    pendingForever();

    const searched = await renderHook({ search: "pricing" });
    expect(ids(searched)).toEqual(["match-1"]);
    expect(searched().hasMore).toBeTrue();
    await leave();

    const plain = await renderHook();
    expect(ids(plain)).toEqual(["chat-1"]);
    await leave();

    const otherSearch = await renderHook({ search: "logo" });
    expect(otherSearch().pageTasks).toEqual([]);
    expect(otherSearch().loading).toBeTrue();
  });

  test("an author's list is remembered apart from the whole team's", async () => {
    stubPages([{ tasks: [makeServerTask("mine-1", T1)], nextCursor: null }]);
    await renderHook({ creatorId: "me" });
    await leave();
    stubPages([{ tasks: [makeServerTask("team-1", T1)], nextCursor: null }]);
    await renderHook();
    await leave();
    pendingForever();

    expect(ids(await renderHook({ creatorId: "me" }))).toEqual(["mine-1"]);
    await leave();
    expect(ids(await renderHook())).toEqual(["team-1"]);
  });
});
