/**
 * Recents stays live while it is open.
 *
 * The page takes its order from its own fetched pages, so before this it never
 * moved: a chat that got a new message stayed buried until the user navigated
 * away and back. These drive the real hook with a hand-cranked clock and cover
 * what the user sees — the active chat rises, older scrolled-in pages stay,
 * the author filter holds, a hidden tab is silent, and the desktop app reuses
 * the shell's poll instead of sending a second request.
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
import { READ_RECEIPT_POLL_INTERVAL_MS } from "../../lib/read-receipt-timing";
import { resetLiveAuthenticatedState } from "../../stores/authenticated-state-registry";
import { type Task, useTaskStore } from "../../stores/task-store";
import { DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS, useDesktopTaskActivityPoll } from "../use-desktop-task-activity-poll";
import {
  mergeNewestPage,
  RECENTS_PAGE_SIZE,
  type RecentsTaskPages,
  useRecentsTaskPages,
} from "../use-recents-task-pages";

const T = (minute: number) => new Date(Date.UTC(2026, 9, 9, 10, minute)).toISOString();

function serverTask(id: string, minute: number, createdBy = "me"): ServerTask {
  return {
    id,
    title: `Chat ${id}`,
    brief: "Build a landing page",
    status: "draft",
    createdAt: T(0),
    updatedAt: T(minute),
    lastActivityAt: T(minute),
    createdBy,
  } as unknown as ServerTask;
}

function task(id: string, minute: number): Task {
  return { id, createdAt: T(0), lastActivityAt: T(minute) } as Task;
}

interface RecordedRequest {
  cursor: string | null;
  limit: number | undefined;
  creator: string | null;
}

let requests: RecordedRequest[] = [];
type Page = { tasks: ServerTask[]; nextCursor: string | null };
let respond: (request: RecordedRequest) => Page | Promise<Page>;
const realDateNow = Date.now;
let fetchSpy: ReturnType<typeof spyOn> | null = null;

// A clock the test turns by hand, for both the page's interval and the shell poll's timeout.
interface Timer {
  id: number;
  cb: () => void;
  fireAt: number;
  everyMs: number | null;
}
let now = 0;
let nextTimerId = 1;
let timers: Timer[] = [];
const win = dom.window as unknown as Record<string, unknown>;
const realTimers = {
  setInterval: win.setInterval,
  clearInterval: win.clearInterval,
  setTimeout: win.setTimeout,
  clearTimeout: win.clearTimeout,
};

async function advance(ms: number) {
  const until = now + ms;
  for (;;) {
    const due = timers.filter((t) => t.fireAt <= until).sort((a, b) => a.fireAt - b.fireAt)[0];
    if (!due) break;
    now = due.fireAt;
    if (due.everyMs === null) timers = timers.filter((t) => t !== due);
    else due.fireAt += due.everyMs;
    await act(async () => {
      due.cb();
    });
  }
  now = until;
}

function setVisibility(value: DocumentVisibilityState) {
  Object.defineProperty(dom.document, "visibilityState", { get: () => value, configurable: true });
}

async function fire(target: EventTarget, type: string) {
  await act(async () => {
    target.dispatchEvent(new dom.window.Event(type) as unknown as Event);
  });
}

let root: Root | null = null;

/** The author the mounted hook lists; change it and call `rerender()` to switch filters. */
const filter: { creatorId: string | null } = { creatorId: null };
let rerender: () => Promise<void> = async () => {};

async function render(options: { creatorId?: string | null; desktop?: boolean } = {}) {
  const seen: { current: RecentsTaskPages | null } = { current: null };
  filter.creatorId = options.creatorId ?? null;
  function Probe() {
    useDesktopTaskActivityPoll(options.desktop === true);
    seen.current = useRecentsTaskPages(filter.creatorId);
    return null;
  }
  rerender = async () => {
    await act(async () => {
      root?.render(<Probe />);
    });
  };
  const container = dom.document.getElementById("root") as unknown as Element;
  await act(async () => {
    root = createRoot(container);
    root.render(<Probe />);
  });
  return () => {
    if (!seen.current) throw new Error("hook never rendered");
    return seen.current;
  };
}

const ids = (hook: () => RecentsTaskPages) => hook().pageTasks.map((t) => t.id);

beforeEach(() => {
  // Lists remembered across visits belong to one sign-in; retiring it keeps
  // one test's scrolled pages out of the next.
  resetLiveAuthenticatedState();
  requests = [];
  now = 0;
  timers = [];
  setVisibility("visible");
  // The refresh spaces itself by wall-clock time; tie that to the hand-cranked clock.
  Date.now = () => 1_800_000_000_000 + now;
  useTaskStore.setState({ tasks: [], taskListMutations: {}, pendingRemovalIds: {}, removalStartedAfterFetch: {} });
  Object.assign(win, {
    setInterval: (cb: () => void, ms: number) => {
      const id = nextTimerId++;
      timers.push({ id, cb, fireAt: now + ms, everyMs: ms });
      return id;
    },
    setTimeout: (cb: () => void, ms: number) => {
      const id = nextTimerId++;
      timers.push({ id, cb, fireAt: now + ms, everyMs: null });
      return id;
    },
    clearInterval: (id: number) => {
      timers = timers.filter((t) => t.id !== id);
    },
    clearTimeout: (id: number) => {
      timers = timers.filter((t) => t.id !== id);
    },
  });
  fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
    mock(async (options?: unknown) => {
      const opts = options as { cursor?: string; limit?: number; creator?: string } | undefined;
      const request = { cursor: opts?.cursor ?? null, limit: opts?.limit, creator: opts?.creator ?? null };
      requests.push(request);
      return { ...(await respond(request)), previewBackfillScheduled: 0 };
    }) as unknown as typeof tasksApi.fetchTaskPage,
  );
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
  Object.assign(win, realTimers);
  Date.now = realDateNow;
  delete win.todesktop;
});

/** A response the test settles by hand, to hold a request in flight. */
function deferred() {
  let resolve!: (page: Page) => void;
  const promise = new Promise<Page>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("Recents in the browser — a chat with new activity rises while you watch", () => {
  test("an older chat that gets a message moves to the top within one interval, older pages stay", async () => {
    let head = [serverTask("a", 30), serverTask("b", 20)];
    respond = (r) =>
      r.cursor === null
        ? { tasks: head, nextCursor: "after-b" }
        : { tasks: [serverTask("c", 10)], nextCursor: "after-c" };
    const hook = await render();
    await act(async () => {
      hook().loadMore();
    });
    expect(ids(hook)).toEqual(["a", "b", "c"]);

    // "c" was scrolled in from the second page; it now has the newest message.
    head = [serverTask("c", 40), serverTask("a", 30)];
    await advance(READ_RECEIPT_POLL_INTERVAL_MS);

    expect(requests.at(-1)).toEqual({ cursor: null, limit: RECENTS_PAGE_SIZE, creator: null });
    expect(ids(hook)).toEqual(["c", "a", "b"]);
    expect(hook().hasMore).toBeTrue();

    // Scrolling on continues after the page loaded before the refresh.
    respond = () => ({ tasks: [serverTask("d", 5)], nextCursor: null });
    await act(async () => {
      hook().loadMore();
    });
    expect(requests.at(-1)?.cursor).toBe("after-c");
    expect(ids(hook)).toEqual(["c", "a", "b", "d"]);
  });

  test("the refresh keeps the author filter on the server", async () => {
    respond = () => ({ tasks: [serverTask("mine", 30)], nextCursor: null });
    await render({ creatorId: "me" });
    await advance(READ_RECEIPT_POLL_INTERVAL_MS);
    expect(requests).toHaveLength(2);
    expect(requests.every((r) => r.creator === "me" && r.limit === RECENTS_PAGE_SIZE)).toBeTrue();
  });

  test("a hidden tab sends nothing for a minute, then refreshes the moment it is shown", async () => {
    respond = () => ({ tasks: [serverTask("a", 30)], nextCursor: null });
    const hook = await render();
    expect(requests).toHaveLength(1);

    setVisibility("hidden");
    await fire(dom.document as unknown as EventTarget, "visibilitychange");
    await advance(60_000);
    expect(requests).toHaveLength(1);

    respond = () => ({ tasks: [serverTask("b", 40), serverTask("a", 30)], nextCursor: null });
    setVisibility("visible");
    await fire(dom.document as unknown as EventTarget, "visibilitychange");
    expect(requests).toHaveLength(2);
    expect(ids(hook)).toEqual(["b", "a"]);
  });

  test("coming back to the window refreshes at once", async () => {
    respond = () => ({ tasks: [serverTask("a", 30)], nextCursor: null });
    await render();
    await fire(dom.window as unknown as EventTarget, "focus");
    expect(requests).toHaveLength(2);
  });

  test("a failed refresh keeps the list and shows no error", async () => {
    respond = () => ({ tasks: [serverTask("a", 30)], nextCursor: null });
    const hook = await render();
    respond = () => {
      throw new Error("network down");
    };
    await advance(READ_RECEIPT_POLL_INTERVAL_MS);
    expect(ids(hook)).toEqual(["a"]);
    expect(hook().error).toBeNull();
  });

  test("returning to the tab fires focus and visibilitychange, and sends one request", async () => {
    respond = () => ({ tasks: [serverTask("a", 30)], nextCursor: "more" });
    await render();
    await fire(dom.window as unknown as EventTarget, "focus");
    await fire(dom.document as unknown as EventTarget, "visibilitychange");
    expect(requests).toHaveLength(2);
  });

  test("a tick while the first page is still loading sends nothing", async () => {
    const first = deferred();
    respond = () => first.promise;
    await render();
    await advance(READ_RECEIPT_POLL_INTERVAL_MS);
    expect(requests).toHaveLength(1);
    await act(async () => {
      first.resolve({ tasks: [serverTask("a", 30)], nextCursor: null });
    });
  });

  test("a refresh that answers after a filter switch never paints the previous author's chats", async () => {
    respond = (r) => ({ tasks: [serverTask(r.creator === "me" ? "mine" : "team", 30)], nextCursor: "more" });
    const hook = await render();
    const late = deferred();
    respond = () => late.promise;
    await advance(READ_RECEIPT_POLL_INTERVAL_MS);

    respond = () => ({ tasks: [serverTask("mine", 30)], nextCursor: "more" });
    filter.creatorId = "me";
    await rerender();
    await act(async () => {
      late.resolve({ tasks: [serverTask("teammate-chat", 50, "teammate")], nextCursor: "more" });
    });

    expect(ids(hook)).toEqual(["mine"]);
  });

  test("when the fresh page is the whole list, a chat archived elsewhere leaves and scrolling stops", async () => {
    respond = (r) =>
      r.cursor === null
        ? { tasks: [serverTask("a", 30)], nextCursor: "after-a" }
        : { tasks: [serverTask("archived-elsewhere", 10)], nextCursor: null };
    const hook = await render();
    await act(async () => {
      hook().loadMore();
    });
    expect(ids(hook)).toEqual(["a", "archived-elsewhere"]);

    respond = () => ({ tasks: [serverTask("a", 30)], nextCursor: null });
    await advance(READ_RECEIPT_POLL_INTERVAL_MS);

    expect(ids(hook)).toEqual(["a"]);
    expect(hook().hasMore).toBeFalse();
  });

  test("a failed first page is retried by the next visible tick, which clears the error", async () => {
    respond = () => {
      throw new Error("network down");
    };
    const hook = await render();
    expect(hook().error).not.toBeNull();

    respond = () => ({ tasks: [serverTask("a", 30)], nextCursor: "after-a" });
    await advance(READ_RECEIPT_POLL_INTERVAL_MS);

    expect(hook().error).toBeNull();
    expect(ids(hook)).toEqual(["a"]);
    expect(hook().hasMore).toBeTrue();
  });
});

describe("Recents in the desktop app — one request per tick, shared with the shell", () => {
  test("the shell poll's page reorders Recents and Recents sends nothing of its own", async () => {
    win.todesktop = {};
    let team = [serverTask("a", 30), serverTask("b", 20, "teammate"), serverTask("c", 10)];
    respond = (r) =>
      r.creator === "me" ? { tasks: [team[0], team[2]], nextCursor: null } : { tasks: team, nextCursor: null };
    const hook = await render({ creatorId: "me", desktop: true });
    expect(requests).toHaveLength(1);
    expect(ids(hook)).toEqual(["a", "c"]);

    team = [serverTask("b", 50, "teammate"), serverTask("c", 40), serverTask("a", 30)];
    await advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS);

    // Exactly one request for the tick: the shell's whole-team page.
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual({ cursor: null, limit: 24, creator: null });
    // Only this author's chats, newest first; the teammate's never mixes in.
    expect(ids(hook)).toEqual(["c", "a"]);
  });

  test("returning to the window adds no request from Recents", async () => {
    win.todesktop = {};
    respond = () => ({ tasks: [serverTask("a", 30)], nextCursor: null });
    await render({ desktop: true });
    await fire(dom.window as unknown as EventTarget, "focus");
    await fire(dom.document as unknown as EventTarget, "visibilitychange");
    // The shell poll answers a visibility return itself; Recents adds nothing.
    expect(requests.filter((r) => r.creator !== null || r.cursor !== null)).toHaveLength(0);
    expect(requests.length).toBeLessThanOrEqual(2);
  });

  test("the whole-team view takes the shell's page as its newest page, so an archived chat leaves", async () => {
    win.todesktop = {};
    respond = () => ({
      tasks: [serverTask("a", 30), serverTask("archived-elsewhere", 20), serverTask("c", 10)],
      nextCursor: "more",
    });
    const hook = await render({ desktop: true });
    respond = () => ({ tasks: [serverTask("c", 40), serverTask("a", 30), serverTask("d", 15)], nextCursor: "more" });
    await advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS);
    expect(ids(hook)).toEqual(["c", "a", "d"]);
  });

  test("an admin's teammate filter keeps chats the team page cannot see", async () => {
    win.todesktop = {};
    respond = (r) =>
      r.creator === "teammate"
        ? { tasks: [serverTask("other-team", 30, "teammate"), serverTask("t1", 20, "teammate")], nextCursor: "more" }
        : { tasks: [serverTask("t1", 20, "teammate")], nextCursor: "more" };
    const hook = await render({ creatorId: "teammate", desktop: true });
    expect(ids(hook)).toEqual(["other-team", "t1"]);

    respond = () => ({ tasks: [serverTask("t1", 45, "teammate")], nextCursor: "more" });
    await advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS);

    expect(ids(hook)).toEqual(["t1", "other-team"]);
  });
});

describe("mergeNewestPage", () => {
  test("puts the fresh page on top and keeps older loaded rows below it", () => {
    const merged = mergeNewestPage(
      [task("a", 30), task("b", 20), task("c", 10)],
      [task("c", 40), task("a", 30)],
      "newest-page",
    );
    expect(merged.map((t) => t.id)).toEqual(["c", "a", "b"]);
  });

  test("drops a loaded row the page skipped although it is at least as new — it is gone", () => {
    const merged = mergeNewestPage(
      [task("a", 30), task("gone", 25), task("b", 20)],
      [task("a", 30), task("b", 20)],
      "newest-page",
    );
    expect(merged.map((t) => t.id)).toEqual(["a", "b"]);
  });

  test("a whole list replaces what was loaded", () => {
    const merged = mergeNewestPage([task("a", 30), task("old", 5)], [task("a", 30)], "whole-list");
    expect(merged.map((t) => t.id)).toEqual(["a"]);
  });

  test("a subset moves and adds rows but never drops one", () => {
    const merged = mergeNewestPage(
      [task("a", 30), task("unseen", 25), task("b", 20)],
      [task("b", 40), task("new", 35)],
      "subset",
    );
    expect(merged.map((t) => t.id)).toEqual(["b", "new", "a", "unseen"]);
  });

  test("a subset row older than everything loaded waits for its own page", () => {
    const merged = mergeNewestPage([task("a", 30), task("b", 20)], [task("ancient", 5)], "subset");
    expect(merged.map((t) => t.id)).toEqual(["a", "b"]);
  });

  test("an empty newest page changes nothing", () => {
    expect(mergeNewestPage([task("a", 30)], [], "newest-page").map((t) => t.id)).toEqual(["a"]);
  });
});
