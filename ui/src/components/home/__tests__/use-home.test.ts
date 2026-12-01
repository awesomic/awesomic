import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { HOME_COLUMNS, type HomeResponse, type HomeTask, homeColumnKey } from "@/api/home";
import type { HomeTaskSource } from "../home-task-source";
import { retainProtectedTask, useHome } from "../use-home";

const homeApi = await import("@/api/home");

function task(column: HomeTask["column"], sourceStatus: string): HomeTask {
  return {
    id: "human_1",
    title: "Logo refinement",
    projectId: "brand",
    projectName: "Brand refresh",
    source: "human",
    column,
    sourceStatus,
    attentionReason: null,
    needsYou: false,
    lastActivityAt: "2026-09-09T12:00:00.000Z",
    excerpt: "Anna: update ready",
    unread: true,
    participants: [{ kind: "talent", id: "anna", name: "Anna", avatarUrl: null, state: "active" }],
    children: [],
  };
}

function columns(item: HomeTask): HomeResponse["columns"] {
  const empty = () => ({ items: [] as HomeTask[], total: 0, nextCursor: null });
  const result = { onHold: empty(), active: empty(), done: empty() };
  const key = item.column === "on_hold" ? "onHold" : item.column;
  result[key] = { items: [item], total: 1, nextCursor: null };
  return result;
}

describe("retainProtectedTask", () => {
  test("defers a live column move while the task link or More menu owns focus", () => {
    const current = columns(task("active", "In progress"));
    const incoming = columns(task("done", "Done"));
    const presented = retainProtectedTask(current, incoming, "human_1");

    expect(presented.active.items).toHaveLength(1);
    expect(presented.active.items[0]).toMatchObject({ column: "active", sourceStatus: "Done" });
    expect(presented.done.items).toHaveLength(0);
    expect(retainProtectedTask(current, incoming, null)).toBe(incoming);
  });
});

describe("useHome", () => {
  type Home = ReturnType<typeof useHome>;
  const globals = globalThis as unknown as Record<string, unknown>;
  const GLOBAL_KEYS = ["document", "window", "requestAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"] as const;
  let previous: Record<string, unknown> = {};
  let previousFocus: HTMLElement["focus"] | null = null;
  let HTMLElementClass: typeof HTMLElement | null = null;
  let root: Root | null = null;
  let home: Home | null = null;
  let active: Element | null = null;
  let frames: FrameRequestCallback[] = [];
  let fetchHome: ReturnType<typeof spyOn<typeof homeApi, "fetchHome">>;

  const agentTask = (column: HomeTask["column"]): HomeTask => ({
    ...task(column, column === "on_hold" ? "On hold" : "Working"),
    id: "task-1",
    source: "agent",
    participants: [],
  });
  const board = (column: HomeTask["column"]): HomeResponse => ({ columns: columns(agentTask(column)) });

  // Each column a list of cards, as the board draws them: a [data-task-id] card holding its link.
  let boardSource: HomeTaskSource = "agent";
  function Board() {
    home = useHome(boardSource);
    const current = home.columns;
    return createElement(
      "div",
      null,
      HOME_COLUMNS.map((column) =>
        createElement(
          "ul",
          { key: column, "data-column": column },
          current[homeColumnKey(column)].items.map((item) =>
            createElement(
              "li",
              { key: item.id, "data-task-id": item.id },
              createElement("a", { href: `/tasks/${item.id}`, "data-task-link": "" }, item.title),
            ),
          ),
        ),
      ),
    );
  }

  /** The column whose list holds the card, as drawn. */
  function drawnColumn(): string | null {
    const card = document.querySelector('[data-task-id="task-1"]');
    return card?.closest("[data-column]")?.getAttribute("data-column") ?? null;
  }

  /** Focus lands on the card's link: linkedom does not track focus, so the test does. */
  function focusCard() {
    const link = document.querySelector('[data-task-id="task-1"] [data-task-link]');
    if (!link) throw new Error("card not drawn");
    active = link;
  }

  /** The column of the card whose link holds focus. */
  function focusedColumn(): string | null {
    if (!active?.hasAttribute("data-task-link")) return null;
    return active.closest("[data-task-id]")?.closest("[data-column]")?.getAttribute("data-column") ?? null;
  }

  async function settle() {
    await act(async () => {
      await Promise.resolve();
    });
    // Focus moves after React has drawn the board, as a browser frame would.
    const pending = frames;
    frames = [];
    for (const frame of pending) frame(0);
  }

  async function mount() {
    await act(async () => {
      root = createRoot(document.getElementById("root") as unknown as Element);
      root.render(createElement(Board));
    });
    await settle();
  }

  beforeEach(() => {
    previous = Object.fromEntries(GLOBAL_KEYS.map((key) => [key, globals[key]]));
    const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.defineProperty(dom.document, "activeElement", { configurable: true, get: () => active });
    // linkedom shares one HTMLElement class across documents: put its own focus back after.
    HTMLElementClass = (dom.window as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement;
    previousFocus = HTMLElementClass.prototype.focus;
    HTMLElementClass.prototype.focus = function (this: HTMLElement) {
      active = this;
    };
    Object.assign(globalThis, {
      document: dom.document,
      window: dom.window,
      IS_REACT_ACT_ENVIRONMENT: true,
      requestAnimationFrame: (callback: FrameRequestCallback) => {
        frames.push(callback);
        return frames.length;
      },
    });
    active = null;
    frames = [];
    home = null;
    boardSource = "agent";
    fetchHome = spyOn(homeApi, "fetchHome");
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
    fetchHome.mockRestore();
    if (HTMLElementClass && previousFocus) HTMLElementClass.prototype.focus = previousFocus;
    HTMLElementClass = null;
    previousFocus = null;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
  });

  test("a refresh that releases the focused card shows it in its new column and keeps focus on it", async () => {
    fetchHome.mockResolvedValueOnce(board("on_hold")).mockResolvedValueOnce(board("active"));
    await mount();
    expect(drawnColumn()).toBe("on_hold");
    focusCard();

    await act(async () => home?.refresh({ releaseTaskId: "task-1" }));
    await settle();

    expect(home?.columns.active.items.map((item) => item.id)).toEqual(["task-1"]);
    expect(home?.columns.onHold.items).toHaveLength(0);
    expect(drawnColumn()).toBe("active");
    // Focus followed the card to its new column, not left on the page.
    expect(focusedColumn()).toBe("active");
  });

  test("without a release, the focused card stays where it is", async () => {
    fetchHome.mockResolvedValueOnce(board("on_hold")).mockResolvedValueOnce(board("active"));
    await mount();
    focusCard();

    await act(async () => home?.refresh());
    await settle();

    expect(home?.columns.onHold.items.map((item) => item.id)).toEqual(["task-1"]);
    expect(home?.columns.active.items).toHaveLength(0);
  });

  test("refreshes asked for during a read run once more after it, and the release survives", async () => {
    fetchHome.mockResolvedValueOnce(board("on_hold"));
    await mount();
    expect(drawnColumn()).toBe("on_hold");
    focusCard();

    // A poll is out when Start task lands; the poll still sees the card held.
    let finishPoll: (response: HomeResponse) => void = () => undefined;
    let finishQueued: (response: HomeResponse) => void = () => undefined;
    fetchHome
      .mockImplementationOnce(() => new Promise<HomeResponse>((resolve) => (finishPoll = resolve)))
      .mockImplementationOnce(() => new Promise<HomeResponse>((resolve) => (finishQueued = resolve)));
    await act(async () => {
      void home?.refresh();
      void home?.refresh();
      void home?.refresh({ releaseTaskId: "task-1" });
      void home?.refresh();
    });
    expect(fetchHome).toHaveBeenCalledTimes(2);

    await act(async () => finishPoll(board("on_hold")));
    await settle();
    // The poll drew the card back in On hold and put focus on it there; one read is queued.
    expect(fetchHome).toHaveBeenCalledTimes(3);
    expect(drawnColumn()).toBe("on_hold");
    focusCard();

    await act(async () => finishQueued(board("active")));
    await settle();

    expect(fetchHome).toHaveBeenCalledTimes(3);
    expect(drawnColumn()).toBe("active");
    expect(home?.columns.onHold.items).toHaveLength(0);
  });

  async function switchSource(next: HomeTaskSource) {
    boardSource = next;
    await act(async () => root?.render(createElement(Board)));
    await settle();
  }

  test("reads the chosen source, and the switch re-reads from the other source's first page", async () => {
    fetchHome.mockResolvedValueOnce(board("on_hold"));
    await mount();
    expect(fetchHome).toHaveBeenLastCalledWith(undefined, undefined, "agent");

    fetchHome.mockResolvedValueOnce({ columns: columns(task("active", "In progress")) });
    await switchSource("human");

    expect(fetchHome).toHaveBeenLastCalledWith(undefined, undefined, "human");
    expect(home?.columns.active.items.map((item) => item.source)).toEqual(["human"]);
    expect(home?.columns.onHold.items).toHaveLength(0);
    expect(home?.initialLoading).toBe(false);
  });

  test("an answer for the source the switch has left is dropped, and the new source is read", async () => {
    fetchHome.mockResolvedValueOnce(board("on_hold"));
    await mount();

    // A poll for Agent is out when the person switches to Human.
    let finishAgentPoll: (response: HomeResponse) => void = () => undefined;
    fetchHome.mockImplementationOnce(() => new Promise<HomeResponse>((resolve) => (finishAgentPoll = resolve)));
    await act(async () => void home?.refresh());
    fetchHome.mockResolvedValueOnce({ columns: columns(task("active", "In progress")) });
    await switchSource("human");
    expect(home?.initialLoading).toBe(true);

    await act(async () => finishAgentPoll(board("done")));
    await settle();

    expect(fetchHome).toHaveBeenLastCalledWith(undefined, undefined, "human");
    expect(home?.columns.done.items).toHaveLength(0);
    expect(home?.columns.active.items.map((item) => item.source)).toEqual(["human"]);
    expect(home?.initialLoading).toBe(false);
  });

  test("a failed old-source read after the switch shows no error for the new source", async () => {
    fetchHome.mockResolvedValueOnce(board("on_hold"));
    await mount();

    let failAgentPoll: (error: Error) => void = () => undefined;
    fetchHome.mockImplementationOnce(() => new Promise<HomeResponse>((_resolve, reject) => (failAgentPoll = reject)));
    await act(async () => void home?.refresh());
    fetchHome.mockResolvedValueOnce({ columns: columns(task("active", "In progress")) });
    await switchSource("human");

    await act(async () => failAgentPoll(new Error("agent poll failed")));
    await settle();

    expect(home?.loadError).toBe(false);
    expect(home?.boardLoaded).toBe(true);
    expect(home?.columns.active.items.map((item) => item.source)).toEqual(["human"]);
  });

  test("when the switch's queued first read fails, loading stops so the error and Retry can show", async () => {
    fetchHome.mockResolvedValueOnce(board("on_hold"));
    await mount();

    let finishAgentPoll: (response: HomeResponse) => void = () => undefined;
    fetchHome.mockImplementationOnce(() => new Promise<HomeResponse>((resolve) => (finishAgentPoll = resolve)));
    await act(async () => void home?.refresh());
    fetchHome.mockRejectedValueOnce(new Error("human read failed"));
    await switchSource("human");

    await act(async () => finishAgentPoll(board("done")));
    await settle();

    expect(home?.initialLoading).toBe(false);
    expect(home?.loadError).toBe(true);
    expect(home?.boardLoaded).toBe(false);
    expect(home?.columns.done.items).toHaveLength(0);
  });

  test("a Load more that fails after the switch marks no error on the new source's column", async () => {
    const paged: HomeResponse = { columns: columns(agentTask("done")) };
    paged.columns.done = { ...paged.columns.done, nextCursor: "MjA" };
    fetchHome.mockResolvedValueOnce(paged);
    await mount();

    let failMore: (error: Error) => void = () => undefined;
    fetchHome.mockImplementationOnce(() => new Promise<HomeResponse>((_resolve, reject) => (failMore = reject)));
    await act(async () => void home?.loadMore("done"));
    fetchHome.mockResolvedValueOnce({ columns: columns(task("active", "In progress")) });
    await switchSource("human");

    await act(async () => failMore(new Error("page failed")));
    await settle();

    expect(home?.loadMoreError.done).toBe(false);
  });

  test("a Load more from before switching away and back is dropped, and does not end the new Load more", async () => {
    const paged = (): HomeResponse => {
      const board: HomeResponse = { columns: columns(agentTask("done")) };
      board.columns.done = { ...board.columns.done, nextCursor: "MjA" };
      return board;
    };
    fetchHome.mockResolvedValueOnce(paged());
    await mount();

    let finishOldMore: (response: HomeResponse) => void = () => undefined;
    fetchHome.mockImplementationOnce(() => new Promise<HomeResponse>((resolve) => (finishOldMore = resolve)));
    await act(async () => void home?.loadMore("done"));
    fetchHome.mockResolvedValueOnce({ columns: columns(task("active", "In progress")) });
    await switchSource("human");
    fetchHome.mockResolvedValueOnce(paged());
    await switchSource("agent");

    // A Load more on the new Agent board is out when the old one finally answers.
    fetchHome.mockImplementationOnce(() => new Promise<HomeResponse>(() => undefined));
    await act(async () => void home?.loadMore("done"));
    const stale: HomeResponse = { columns: columns({ ...agentTask("done"), id: "stale-page-two" }) };
    await act(async () => finishOldMore(stale));
    await settle();

    expect(home?.columns.done.items.map((item) => item.id)).toEqual(["task-1"]);
    expect(home?.loadingMore.done).toBe(true);
  });

  test("a switch forgets the other side's sync time, so a failed first read shows the error, not 'delayed'", async () => {
    fetchHome.mockResolvedValueOnce(board("on_hold"));
    await mount();
    // The Agent board last synced five minutes ago when the person switches.
    const realNow = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(realNow + 5 * 60_000);
    try {
      fetchHome.mockRejectedValueOnce(new Error("human read failed"));
      await switchSource("human");

      expect(home?.loadError).toBe(true);
      expect(home?.delayedMinutes).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });
});
