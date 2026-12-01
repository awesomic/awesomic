import { beforeEach, describe, expect, test } from "bun:test";
import { viewTabOwners } from "../../lib/chat-view-tabs";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import { resetLiveAuthenticatedState } from "../authenticated-state-registry";
import { panesOf } from "../tabs-layout";
import { canDropTab, canMovePane, FIRST_PANE_ID, useTabsStore } from "../tabs-store";

installStoragePolyfills();

/** Open chat tabs with these ids, one pane showing `active`. */
function seed(ids: string[], active: string) {
  useTabsStore.setState({
    tabs: ids.map((id) => ({ id, kind: "chat" as const, path: `/tasks/${id}`, title: id.toUpperCase() })),
    activeTabId: null,
    activationSeq: 0,
    layout: null,
    focusedPaneId: null,
    parkedLayouts: [],
  });
  useTabsStore.getState().activateTab(active);
}

function focused(): string {
  const id = useTabsStore.getState().focusedPaneId;
  if (!id) throw new Error("expected a focused pane");
  return id;
}

/** The tab each pane shows, in reading order. */
function paneTabs(): string[] {
  return panesOf(useTabsStore.getState().layout).map((pane) => pane.tabId);
}

function paneOf(tabId: string): string {
  const pane = panesOf(useTabsStore.getState().layout).find((item) => item.tabId === tabId);
  if (!pane) throw new Error(`no pane shows ${tabId}`);
  return pane.id;
}

describe("tabs store", () => {
  beforeEach(() => {
    globalThis.localStorage.clear();
    useTabsStore.setState({
      tabs: [],
      activeTabId: null,
      activationSeq: 0,
      layout: null,
      focusedPaneId: null,
      parkedLayouts: [],
    });
  });
  test("opens, deduplicates, retargets the full descriptor and closes with neighbor activation", () => {
    const store = useTabsStore.getState();
    store.openTab({ kind: "chat", path: "/tasks/a" });
    const first = useTabsStore.getState().activeTabId;
    store.openTab({ kind: "file", path: "/files?a" });
    const second = useTabsStore.getState().activeTabId;
    store.openTab({ kind: "chat", path: "/tasks/a" });
    expect(useTabsStore.getState().activeTabId).toBe(first);
    if (second) {
      store.activateTab(second);
      store.closeTab(second);
    }
    expect(useTabsStore.getState().activeTabId).toBe(first);
    store.syncRouteTab({ kind: "preview", path: "/projects", title: "Projects" });
    expect(useTabsStore.getState().tabs[0]).toMatchObject({
      kind: "preview",
      path: "/projects",
      title: "Projects",
    });
  });

  test("opens the very first tab in front even when asked for the background", () => {
    useTabsStore.setState({ tabs: [], activeTabId: null });
    useTabsStore.getState().openTab({ kind: "chat", path: "/tasks/first", title: "First" }, { background: true });
    const state = useTabsStore.getState();
    expect(state.tabs).toHaveLength(1);
    expect(state.activeTabId).toBe(state.tabs[0]?.id ?? "missing");
  });

  test("opens a background tab without leaving the current one, and never duplicates it", () => {
    const store = useTabsStore.getState();
    store.openTab({ kind: "chat", path: "/tasks/current" });
    const current = useTabsStore.getState().activeTabId;
    const seq = useTabsStore.getState().activationSeq;

    store.openTab({ kind: "chat", path: "/tasks/other", title: "Other" }, { background: true });
    store.openTab({ kind: "chat", path: "/tasks/other", title: "Other" }, { background: true });

    const state = useTabsStore.getState();
    expect(state.activeTabId).toBe(current);
    expect(state.activationSeq).toBe(seq);
    expect(state.tabs.map((tab) => tab.path)).toEqual(["/tasks/current", "/tasks/other"]);
    expect(state.tabs[1]).toMatchObject({ kind: "chat", title: "Other" });
  });

  test("seeds the current route as the permanent first tab without claiming an activation", () => {
    useTabsStore.getState().syncRouteTab({ kind: "chat", path: "/new", title: "New chat" });

    expect(useTabsStore.getState()).toMatchObject({
      activeTabId: expect.any(String),
      activationSeq: 0,
      tabs: [{ kind: "chat", path: "/new", title: "New chat" }],
    });
  });

  test("reorders tabs without changing which one is active", () => {
    useTabsStore.setState({
      tabs: [
        { id: "a", kind: "chat", path: "/tasks/a", title: "A" },
        { id: "b", kind: "file", path: "/b", title: "B" },
        { id: "c", kind: "preview", path: "/c", title: "C" },
      ],
      activeTabId: "b",
      activationSeq: 0,
    });

    useTabsStore.getState().reorderTab(0, 2);

    expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(["b", "c", "a"]);
    // Reordering is not an activation: nothing may navigate because of it.
    expect(useTabsStore.getState().activeTabId).toBe("b");
    expect(useTabsStore.getState().activationSeq).toBe(0);
  });

  test("ignores a reorder that names an index outside the strip", () => {
    const tabs = [
      { id: "a", kind: "chat" as const, path: "/tasks/a", title: "A" },
      { id: "b", kind: "file" as const, path: "/b", title: "B" },
    ];
    useTabsStore.setState({ tabs, activeTabId: "a", activationSeq: 0 });

    for (const [from, to] of [
      [-1, 1],
      [0, 2],
      [2, 0],
      [1, -1],
      [1, 1],
    ]) {
      useTabsStore.getState().reorderTab(from as number, to as number);
      expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(["a", "b"]);
    }
  });

  test("keeps every pane on its tab across a reorder", () => {
    seed(["a", "b", "c"], "a");
    useTabsStore.getState().dropTab("c", focused(), "right");
    const before = paneTabs();

    useTabsStore.getState().reorderTab(2, 0);

    expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(["c", "a", "b"]);
    expect(paneTabs()).toEqual(before);
    expect(useTabsStore.getState().activeTabId).toBe("c");
  });

  test("keeps the sole tab open", () => {
    useTabsStore.setState({
      tabs: [{ id: "only", kind: "chat", path: "/tasks/a", title: "A" }],
      activeTabId: "only",
    });

    useTabsStore.getState().closeTab("only");

    expect(useTabsStore.getState()).toMatchObject({ activeTabId: "only", tabs: [{ id: "only" }] });
  });

  test("rejects an unadmitted link at the store boundary", () => {
    useTabsStore.getState().openTab({ kind: "link", path: "/link?url=javascript%3Aalert(1)", title: "Bad" });

    expect(useTabsStore.getState().tabs).toEqual([]);
  });

  test("clears persisted tabs when authenticated state is reset", () => {
    useTabsStore.getState().openTab({ kind: "chat", path: "/tasks/private" });
    expect(JSON.parse(globalThis.localStorage.getItem(STORAGE_KEYS.studioTabs) ?? "null").state.tabs).toHaveLength(1);

    resetLiveAuthenticatedState();

    expect(useTabsStore.getState().tabs).toEqual([]);
    expect(useTabsStore.getState().activeTabId).toBeNull();
    const persisted = JSON.parse(globalThis.localStorage.getItem(STORAGE_KEYS.studioTabs) ?? "null");
    expect(persisted.state.tabs).toEqual([]);
    expect(persisted.state.activeTabId).toBeNull();
  });

  test("any tab splits beside the focused pane, a chat included, and focus follows it", () => {
    seed(["a", "b", "c"], "a");
    const seq = useTabsStore.getState().activationSeq;

    useTabsStore.getState().dropTab("b", focused(), "right");

    expect(paneTabs()).toEqual(["a", "b"]);
    expect(useTabsStore.getState()).toMatchObject({ activeTabId: "b", activationSeq: seq + 1, activationMode: "push" });
    expect(useTabsStore.getState().layout).toMatchObject({ type: "split", direction: "row" });
  });

  test("a tab dropped on a pane's top or left edge lands before it, in a column or a row", () => {
    seed(["a", "b", "c"], "a");
    useTabsStore.getState().dropTab("b", focused(), "top");
    expect(paneTabs()).toEqual(["b", "a"]);
    expect(useTabsStore.getState().layout).toMatchObject({ type: "split", direction: "column" });
  });

  test("activating a tab no pane shows takes the window alone and parks the split it leaves", () => {
    seed(["a", "b", "c"], "a");
    useTabsStore.getState().dropTab("b", focused(), "right");
    useTabsStore.getState().focusPane(paneOf("a"));

    useTabsStore.getState().activateTab("c");

    expect(paneTabs()).toEqual(["c"]);
    expect(useTabsStore.getState().activeTabId).toBe("c");
    expect(useTabsStore.getState().parkedLayouts).toHaveLength(1);
  });

  test("activating a tab another pane shows moves focus there instead of duplicating it", () => {
    seed(["a", "b"], "a");
    useTabsStore.getState().dropTab("b", focused(), "right");
    useTabsStore.getState().activateTab("a");

    expect(paneTabs()).toEqual(["a", "b"]);
    expect(useTabsStore.getState().focusedPaneId).toBe(paneOf("a"));
  });

  test("focusing a pane replaces the history entry instead of stacking one", () => {
    seed(["a", "b"], "a");
    useTabsStore.getState().dropTab("b", focused(), "right");
    const seq = useTabsStore.getState().activationSeq;

    useTabsStore.getState().focusPane(paneOf("a"));

    expect(useTabsStore.getState()).toMatchObject({
      activeTabId: "a",
      activationSeq: seq + 1,
      activationMode: "replace",
    });
  });

  test("splitting the only pane by its own tab fills the other side with the nearest tab", () => {
    seed(["a", "b", "c"], "b");

    useTabsStore.getState().dropTab("b", focused(), "right");

    expect(paneTabs()).toEqual(["c", "b"]);
    expect(useTabsStore.getState().activeTabId).toBe("b");
  });

  test("splitting the only tab is a no-op", () => {
    seed(["a"], "a");
    expect(canDropTab(useTabsStore.getState(), "a", focused(), "right")).toBe(false);
    useTabsStore.getState().dropTab("a", focused(), "right");
    expect(paneTabs()).toEqual(["a"]);
  });

  test("a tab dropped into another pane's centre replaces that pane's tab and leaves its own pane", () => {
    seed(["a", "b", "c"], "a");
    useTabsStore.getState().dropTab("b", focused(), "right");
    useTabsStore.getState().dropTab("c", paneOf("b"), "bottom");
    expect(paneTabs()).toEqual(["a", "b", "c"]);

    useTabsStore.getState().dropTab("c", paneOf("a"), "center");

    expect(paneTabs()).toEqual(["c", "b"]);
    expect(useTabsStore.getState().activeTabId).toBe("c");
  });

  test("refuses a drop that changes nothing, and a fifth pane", () => {
    seed(["a", "b", "c", "d", "e"], "a");
    const store = useTabsStore.getState();
    expect(canDropTab(useTabsStore.getState(), "a", focused(), "center")).toBe(false);
    store.dropTab("b", focused(), "right");
    store.dropTab("c", focused(), "bottom");
    store.dropTab("d", focused(), "bottom");
    expect(panesOf(useTabsStore.getState().layout)).toHaveLength(4);

    expect(canDropTab(useTabsStore.getState(), "e", focused(), "left")).toBe(false);
    expect(canDropTab(useTabsStore.getState(), "e", focused(), "center")).toBe(true);
  });

  test("closing a split tab closes its pane and hands focus to the pane that takes its place", () => {
    seed(["a", "b", "c"], "a");
    useTabsStore.getState().dropTab("b", focused(), "right");

    useTabsStore.getState().closeTab("b");

    expect(paneTabs()).toEqual(["a"]);
    expect(useTabsStore.getState().activeTabId).toBe("a");
  });

  test("closing a pane keeps its tab in the strip", () => {
    seed(["a", "b"], "a");
    useTabsStore.getState().dropTab("b", focused(), "right");

    useTabsStore.getState().closePane(paneOf("b"));

    expect(paneTabs()).toEqual(["a"]);
    expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(["a", "b"]);
    expect(useTabsStore.getState().activeTabId).toBe("a");
  });

  test("close other tabs leaves one tab in one pane", () => {
    seed(["a", "b", "c"], "a");
    useTabsStore.getState().dropTab("b", focused(), "right");

    useTabsStore.getState().closeOtherTabs("c");

    expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(["c"]);
    expect(paneTabs()).toEqual(["c"]);
  });

  test("close other tabs keeps the kept tab's pane, so its page is not remounted", () => {
    seed(["a", "b"], "a");
    useTabsStore.getState().dropTab("b", focused(), "right");
    const paneB = paneOf("b");

    useTabsStore.getState().closeOtherTabs("b");

    expect(useTabsStore.getState().layout).toEqual({ type: "pane", id: paneB, tabId: "b" });
    expect(useTabsStore.getState().focusedPaneId).toBe(paneB);
  });

  test("the window's first pane has a fixed id the shell can render before any tab exists", () => {
    seed(["a"], "a");
    expect(focused()).toBe(FIRST_PANE_ID);
  });

  test("closing the focused pane's tab moves focus without a new history entry", () => {
    seed(["a", "b"], "a");
    useTabsStore.getState().dropTab("b", focused(), "right");

    useTabsStore.getState().closeTab("b");

    expect(useTabsStore.getState()).toMatchObject({ activeTabId: "a", activationMode: "replace" });
  });

  test("a retitle of the active tab never moves focus to another tab on the same address", () => {
    seed(["a", "b"], "a");
    useTabsStore.getState().dropTab("b", focused(), "right");
    useTabsStore.getState().navigateTab("b", { kind: "chat", path: "/tasks/a" });
    useTabsStore.getState().focusPane(paneOf("b"));

    useTabsStore.getState().syncRouteTab({ kind: "chat", path: "/tasks/a", title: "Renamed" });

    expect(useTabsStore.getState().activeTabId).toBe("b");
    expect(useTabsStore.getState().tabs.find((tab) => tab.id === "b")?.title).toBe("Renamed");
  });

  test("a window address another tab already holds activates that tab instead of duplicating it", () => {
    seed(["a", "b"], "a");
    useTabsStore.getState().dropTab("b", focused(), "right");
    useTabsStore.getState().focusPane(paneOf("a"));
    const seq = useTabsStore.getState().activationSeq;

    useTabsStore.getState().syncRouteTab({ kind: "chat", path: "/tasks/b" });

    expect(useTabsStore.getState().tabs.map((tab) => tab.path)).toEqual(["/tasks/a", "/tasks/b"]);
    expect(useTabsStore.getState()).toMatchObject({ activeTabId: "b", activationSeq: seq });
    expect(useTabsStore.getState().focusedPaneId).toBe(paneOf("b"));
  });

  test("a pane navigating itself moves its tab without taking focus", () => {
    seed(["a", "b"], "a");
    useTabsStore.getState().dropTab("b", focused(), "right");
    useTabsStore.getState().focusPane(paneOf("a"));
    const seq = useTabsStore.getState().activationSeq;

    useTabsStore.getState().navigateTab("b", { kind: "preview", path: "/recents", title: "Recents" });

    expect(useTabsStore.getState().tabs.find((tab) => tab.id === "b")).toMatchObject({
      path: "/recents",
      kind: "preview",
    });
    expect(useTabsStore.getState()).toMatchObject({ activeTabId: "a", activationSeq: seq });
  });

  test("a resize is clamped so no pane collapses", () => {
    seed(["a", "b"], "a");
    useTabsStore.getState().dropTab("b", focused(), "right");
    const layout = useTabsStore.getState().layout;
    if (layout?.type !== "split") throw new Error("expected a split");

    useTabsStore.getState().resizeSplit(layout.id, 0.99);

    expect(useTabsStore.getState().layout).toMatchObject({ ratio: 0.85 });
  });

  test("restores a saved layout and upgrades the old pinned split into two panes", () => {
    const tabs = [
      { id: "a", kind: "chat", path: "/tasks/a", title: "A" },
      { id: "b", kind: "file", path: "/files/b", title: "B" },
    ];
    globalThis.localStorage.setItem(
      STORAGE_KEYS.studioTabs,
      JSON.stringify({ state: { tabs, activeTabId: "a", activationSeq: 3, splitTabId: "b" }, version: 0 }),
    );

    void useTabsStore.persist.rehydrate();

    expect(paneTabs()).toEqual(["a", "b"]);
    expect(useTabsStore.getState().focusedPaneId).toBe(paneOf("a"));
  });

  test("drops panes whose tab is gone from a saved layout", () => {
    const tabs = [{ id: "a", kind: "chat", path: "/tasks/a", title: "A" }];
    const layout = {
      type: "split",
      id: "s",
      direction: "row",
      ratio: 0.4,
      a: { type: "pane", id: "p1", tabId: "a" },
      b: { type: "pane", id: "p2", tabId: "ghost" },
    };
    globalThis.localStorage.setItem(
      STORAGE_KEYS.studioTabs,
      JSON.stringify({ state: { tabs, activeTabId: "a", activationSeq: 0, layout, focusedPaneId: "p2" }, version: 0 }),
    );

    void useTabsStore.persist.rehydrate();

    expect(useTabsStore.getState().layout).toEqual({ type: "pane", id: "p1", tabId: "a" });
    expect(useTabsStore.getState().focusedPaneId).toBe("p1");
  });

  // The caller (useTabOwnedNavigate) navigates itself; a bump here made
  // useTabRouteSync push the same path a second time, so Back stayed put.
  test("retargets a tab without claiming an activation, on both the existing and reopen branches", () => {
    const store = useTabsStore.getState();
    store.openTab({ kind: "chat", path: "/new" });
    const owner = useTabsStore.getState().activeTabId;
    const seq = useTabsStore.getState().activationSeq;
    if (!owner) throw new Error("expected an active tab");

    store.retargetTab(owner, { kind: "chat", path: "/tasks/a" });
    expect(useTabsStore.getState()).toMatchObject({ activeTabId: owner, activationSeq: seq });
    expect(useTabsStore.getState().tabs.find((tab) => tab.id === owner)?.path).toBe("/tasks/a");

    store.retargetTab("closed-tab", { kind: "chat", path: "/tasks/b" });
    const reopened = useTabsStore.getState().tabs.find((tab) => tab.path === "/tasks/b");
    expect(reopened).toBeDefined();
    expect(useTabsStore.getState()).toMatchObject({ activeTabId: reopened?.id, activationSeq: seq });
  });

  describe("moving a pane", () => {
    /** a | (b over c), focus on c. */
    function threeUp() {
      seed(["a", "b", "c", "d"], "a");
      useTabsStore.getState().dropTab("b", focused(), "right");
      useTabsStore.getState().dropTab("c", paneOf("b"), "bottom");
    }

    test("onto another pane's edge moves it there, keeping its tab, and focus follows it", () => {
      threeUp();
      useTabsStore.getState().focusPane(paneOf("b"));
      const movedPaneId = paneOf("a");
      const seq = useTabsStore.getState().activationSeq;

      useTabsStore.getState().movePane(movedPaneId, paneOf("c"), "right");

      expect(paneTabs()).toEqual(["b", "c", "a"]);
      expect(paneOf("a")).toBe(movedPaneId);
      expect(useTabsStore.getState()).toMatchObject({
        activeTabId: "a",
        focusedPaneId: movedPaneId,
        activationSeq: seq + 1,
        activationMode: "replace",
      });
      expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(["a", "b", "c", "d"]);
    });

    test("moving the focused pane keeps focus on its tab without claiming a new activation", () => {
      threeUp();
      const seq = useTabsStore.getState().activationSeq;
      expect(useTabsStore.getState().activeTabId).toBe("c");

      useTabsStore.getState().movePane(paneOf("c"), paneOf("a"), "top");

      expect(paneTabs()).toEqual(["c", "a", "b"]);
      expect(useTabsStore.getState()).toMatchObject({ activeTabId: "c", focusedPaneId: paneOf("c") });
      expect(useTabsStore.getState().activationSeq).toBe(seq);
    });

    test("onto another pane's centre swaps the two tabs, so neither leaves the screen", () => {
      threeUp();
      useTabsStore.getState().movePane(paneOf("a"), paneOf("c"), "center");

      expect(paneTabs()).toEqual(["c", "b", "a"]);
      expect(useTabsStore.getState().activeTabId).toBe("a");
      expect(useTabsStore.getState().focusedPaneId).toBe(paneOf("a"));
    });

    test("works with four panes, never adds one, and refuses moves that change nothing", () => {
      threeUp();
      useTabsStore.getState().dropTab("d", paneOf("a"), "bottom");
      expect(panesOf(useTabsStore.getState().layout)).toHaveLength(4);
      const state = useTabsStore.getState();
      expect(canMovePane(state, paneOf("a"), paneOf("b"), "left")).toBe(true);
      expect(canMovePane(state, paneOf("a"), paneOf("a"), "left")).toBe(false);
      expect(canMovePane(state, paneOf("a"), paneOf("a"), "center")).toBe(false);
      expect(canMovePane(state, "nope", paneOf("a"), "left")).toBe(false);

      useTabsStore.getState().movePane(paneOf("a"), paneOf("b"), "left");
      expect(panesOf(useTabsStore.getState().layout)).toHaveLength(4);
      expect(new Set(paneTabs())).toEqual(new Set(["a", "b", "c", "d"]));

      const before = useTabsStore.getState();
      useTabsStore.getState().movePane(paneOf("a"), paneOf("a"), "right");
      expect(useTabsStore.getState()).toBe(before);
    });
  });

  describe("putting a pane back as a tab", () => {
    test("closes the pane, keeps its tab in the strip, and hands focus to the remaining pane", () => {
      seed(["a", "b", "c"], "a");
      useTabsStore.getState().dropTab("b", focused(), "right");

      useTabsStore.getState().unsplitPane(paneOf("b"));

      expect(paneTabs()).toEqual(["a"]);
      expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(["a", "b", "c"]);
      expect(useTabsStore.getState().activeTabId).toBe("a");
    });

    test("places the tab before the strip slot it was dropped on", () => {
      seed(["a", "b", "c", "d"], "a");
      useTabsStore.getState().dropTab("c", focused(), "right");

      useTabsStore.getState().unsplitPane(paneOf("a"), 0);
      expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(["a", "b", "c", "d"]);
      useTabsStore.getState().dropTab("a", focused(), "left");
      useTabsStore.getState().unsplitPane(paneOf("a"), 4);
      expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(["b", "c", "d", "a"]);
      useTabsStore.getState().dropTab("a", focused(), "left");
      useTabsStore.getState().unsplitPane(paneOf("a"), 1);
      expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(["b", "a", "c", "d"]);
      expect(paneTabs()).toEqual(["c"]);
      expect(useTabsStore.getState().activeTabId).toBe("c");
    });

    test("the last pane cannot be put back", () => {
      seed(["a", "b"], "a");
      const before = useTabsStore.getState();
      useTabsStore.getState().unsplitPane(focused(), 1);
      expect(useTabsStore.getState()).toBe(before);
    });
  });
});

describe("opening a tab beside another", () => {
  const VIEW = { kind: "preview" as const, path: "/tasks/a?view=preview&layout=full", title: "Preview · A" };
  const OTHER_VIEW = { kind: "file" as const, path: "/tasks/a?view=files&layout=full", title: "Files · A" };

  beforeEach(() => {
    globalThis.localStorage.clear();
    seed(["a", "b"], "a");
  });

  function splitOf(tabId: string) {
    const layout = useTabsStore.getState().layout;
    if (layout?.type !== "split") throw new Error("expected a split");
    const sides = [layout.a, layout.b].map((node) => (node.type === "pane" ? node.tabId : null));
    if (!sides.includes(tabId)) throw new Error(`the split does not hold ${tabId}`);
    return layout;
  }

  test("splits the anchor's pane to the right, with the anchor keeping the given share", () => {
    useTabsStore.getState().openTabBeside(VIEW, "a", { ratio: 0.3 });
    const state = useTabsStore.getState();
    const view = state.tabs.find((tab) => tab.path === VIEW.path);
    expect(view?.title).toBe("Preview · A");
    expect(paneTabs()).toEqual(["a", view?.id ?? "missing"]);
    expect(splitOf("a").ratio).toBeCloseTo(0.3);
    expect(state.activeTabId).toBe(view?.id ?? "missing");
  });

  test("a view beside its chat replaces the window's entry: the chat is still on screen", () => {
    useTabsStore.getState().openTabBeside(VIEW, "a");
    expect(useTabsStore.getState().activationMode).toBe("replace");
    // Clicking back into the chat replaces too, so Back never lands on a duplicate.
    useTabsStore.getState().focusPane(paneOf("a"));
    expect(useTabsStore.getState().activationMode).toBe("replace");
  });

  test("swapping the view beside the chat for another replaces the window's entry", () => {
    useTabsStore.getState().openTabBeside(VIEW, "a");
    const viewPane = focused();
    const before = useTabsStore.getState().activationSeq;
    useTabsStore.getState().openTabBeside(OTHER_VIEW, "a", { replacePaneId: viewPane });
    expect(useTabsStore.getState().activationSeq).toBe(before + 1);
    expect(useTabsStore.getState().activationMode).toBe("replace");
  });

  test("without focus the anchor keeps the window: no activation is claimed", () => {
    const before = useTabsStore.getState();
    useTabsStore.getState().openTabBeside(VIEW, "a", { focus: false });
    const state = useTabsStore.getState();
    expect(paneTabs()).toHaveLength(2);
    expect(state.activeTabId).toBe("a");
    expect(state.focusedPaneId).toBe(before.focusedPaneId);
    expect(state.activationSeq).toBe(before.activationSeq);
  });

  test("is idempotent by address: a tab already on screen is focused, never duplicated", () => {
    useTabsStore.getState().openTabBeside(VIEW, "a", { focus: false });
    const once = useTabsStore.getState();
    useTabsStore.getState().openTabBeside(VIEW, "a", { focus: false });
    expect(useTabsStore.getState()).toBe(once);

    useTabsStore.getState().openTabBeside(VIEW, "a", { focus: true });
    const state = useTabsStore.getState();
    expect(state.tabs.filter((tab) => tab.path === VIEW.path)).toHaveLength(1);
    expect(paneTabs()).toHaveLength(2);
    expect(state.activeTabId).toBe(state.tabs.find((tab) => tab.path === VIEW.path)?.id ?? "missing");
    expect(state.activationSeq).toBe(once.activationSeq + 1);
  });

  test("swaps into the pane it is told to replace", () => {
    useTabsStore.getState().openTabBeside(VIEW, "a", { focus: false });
    const viewPane = paneOf(useTabsStore.getState().tabs.find((tab) => tab.path === VIEW.path)?.id ?? "");
    useTabsStore.getState().openTabBeside(OTHER_VIEW, "a", { replacePaneId: viewPane, focus: false });
    const state = useTabsStore.getState();
    const files = state.tabs.find((tab) => tab.path === OTHER_VIEW.path);
    expect(paneTabs()).toEqual(["a", files?.id ?? "missing"]);
    expect(paneOf(files?.id ?? "")).toBe(viewPane);
    expect(state.activeTabId).toBe("a");
  });

  test("without focus, replacing the pane that holds the active tab shows the new tab there", () => {
    useTabsStore.getState().openTabBeside(VIEW, "a", { focus: true });
    const viewPane = focused();
    useTabsStore.getState().openTab(OTHER_VIEW, { background: true });
    const before = useTabsStore.getState();
    const files = before.tabs.find((tab) => tab.path === OTHER_VIEW.path);
    expect(files && paneTabs().includes(files.id)).toBe(false);

    useTabsStore.getState().openTabBeside(OTHER_VIEW, "a", { replacePaneId: viewPane, focus: false });
    const state = useTabsStore.getState();
    expect(paneTabs()).toEqual(["a", files?.id ?? "missing"]);
    expect(paneOf(files?.id ?? "")).toBe(viewPane);
    expect(state.activeTabId).toBe(files?.id ?? "missing");
    expect(state.focusedPaneId).toBe(viewPane);
    // The focused pane renders the window's address, so the window must follow.
    expect(state.activationSeq).toBe(before.activationSeq + 1);
  });

  test("opens below when asked for the bottom edge", () => {
    useTabsStore.getState().openTabBeside(VIEW, "a", { edge: "bottom" });
    const layout = useTabsStore.getState().layout;
    expect(layout?.type === "split" ? layout.direction : null).toBe("column");
  });

  test("with no room for another pane it opens in the anchor's pane, like a tab switch", () => {
    seed(["a", "b", "c", "d"], "a");
    const store = useTabsStore.getState();
    store.dropTab("b", focused(), "right");
    store.dropTab("c", focused(), "right");
    store.dropTab("d", focused(), "right");
    expect(paneTabs()).toHaveLength(4);
    const anchorPane = paneOf("a");
    const before = useTabsStore.getState().activationSeq;

    useTabsStore.getState().openTabBeside(VIEW, "a", { focus: false });
    const state = useTabsStore.getState();
    const view = state.tabs.find((tab) => tab.path === VIEW.path);
    expect(paneTabs()).toHaveLength(4);
    expect(paneOf(view?.id ?? "")).toBe(anchorPane);
    expect(state.activeTabId).toBe(view?.id ?? "missing");
    // The anchor left the screen, so the window has somewhere new to be.
    expect(state.activationSeq).toBe(before + 1);
    expect(state.activationMode).toBe("push");
  });
});

describe("a tab keeps the split it was left in", () => {
  const OTHER_VIEW_A = { kind: "file" as const, path: "/tasks/a?view=files&layout=full", title: "Files · A" };
  const PREVIEW_A = { kind: "preview" as const, path: "/tasks/a?view=preview&layout=full", title: "Preview · A" };
  const PREVIEW_B = { kind: "preview" as const, path: "/tasks/b?view=preview&layout=full", title: "Preview · B" };
  const store = () => useTabsStore.getState();
  const idOf = (path: string) => store().tabs.find((tab) => tab.path === path)?.id ?? "missing";
  /** Paths shown in the window, in reading order. */
  const shown = () =>
    panesOf(store().layout).map((pane) => store().tabs.find((tab) => tab.id === pane.tabId)?.path ?? "?");

  beforeEach(() => {
    globalThis.localStorage.clear();
    seed(["a", "b", "c"], "a");
    // The tabs' ids are their letters; their paths are /tasks/<letter>.
    store().openTabBeside(PREVIEW_A, "a", { ratio: 0.4 });
    store().focusPane(paneOf("a"));
  });

  test("another chat's tab shows alone, not beside the first chat's preview", () => {
    store().activateTab("b");
    expect(shown()).toEqual(["/tasks/b"]);
    expect(store().activeTabId).toBe("b");
  });

  test("it does not matter which pane had focus when the tab is switched", () => {
    store().focusPane(paneOf(idOf(PREVIEW_A.path)));
    store().activateTab("b");
    expect(shown()).toEqual(["/tasks/b"]);
  });

  test("going back restores the chat with its preview, at the share it had", () => {
    store().resizeSplit((store().layout as { id: string }).id, 0.3);
    store().activateTab("b");
    store().activateTab("a");
    expect(shown()).toEqual(["/tasks/a", PREVIEW_A.path]);
    expect((store().layout as { ratio: number }).ratio).toBe(0.3);
    expect(store().focusedPaneId).toBe(paneOf("a"));
    expect(store().parkedLayouts).toEqual([]);
  });

  test("the preview's own tab brings the pair back too, with focus on the preview", () => {
    store().activateTab("b");
    store().activateTab(idOf(PREVIEW_A.path));
    expect(shown()).toEqual(["/tasks/a", PREVIEW_A.path]);
    expect(store().focusedPaneId).toBe(paneOf(idOf(PREVIEW_A.path)));
  });

  test("each chat comes back with its own view", () => {
    store().activateTab("b");
    store().openTabBeside(PREVIEW_B, "b", { ratio: 0.5 });
    store().activateTab("c");
    expect(shown()).toEqual(["/tasks/c"]);
    store().activateTab("a");
    expect(shown()).toEqual(["/tasks/a", PREVIEW_A.path]);
    store().activateTab("b");
    expect(shown()).toEqual(["/tasks/b", PREVIEW_B.path]);
    store().activateTab("c");
    expect(shown()).toEqual(["/tasks/c"]);
  });

  test("a split the person dragged together comes back the same way", () => {
    store().activateTab("b");
    store().dropTab("c", paneOf("b"), "bottom");
    store().activateTab("a");
    expect(shown()).toEqual(["/tasks/a", PREVIEW_A.path]);
    store().activateTab("c");
    expect(shown()).toEqual(["/tasks/b", "/tasks/c"]);
  });

  test("a preview closed by hand is not brought back", () => {
    store().closePane(paneOf(idOf(PREVIEW_A.path)));
    store().activateTab("b");
    store().activateTab("a");
    expect(shown()).toEqual(["/tasks/a"]);
    expect(store().parkedLayouts).toEqual([]);
  });

  test("a chat opened new takes the window alone and parks the split", () => {
    store().openTab({ kind: "chat", path: "/tasks/new", title: "New" });
    expect(shown()).toEqual(["/tasks/new"]);
    store().activateTab("a");
    expect(shown()).toEqual(["/tasks/a", PREVIEW_A.path]);
  });

  test("closing a tab removes it from parked splits, and a split of one is dropped", () => {
    store().activateTab("b");
    store().closeTab(idOf(PREVIEW_A.path));
    expect(store().parkedLayouts).toEqual([]);
    store().activateTab("a");
    expect(shown()).toEqual(["/tasks/a"]);
  });

  test("a tab is never in the window and in a parked split at once", () => {
    store().activateTab("b");
    // The preview is dragged into the window while its chat sits in a parked split.
    store().dropTab(idOf(PREVIEW_A.path), paneOf("b"), "right");
    expect(shown()).toEqual(["/tasks/b", PREVIEW_A.path]);
    expect(store().parkedLayouts).toEqual([]);
    store().activateTab("a");
    expect(shown()).toEqual(["/tasks/a"]);
  });

  test("with no room beside the chat, the view still replaces the chat's pane rather than parking the window", () => {
    store().dropTab("b", paneOf("a"), "bottom");
    store().dropTab("c", paneOf("a"), "left");
    expect(paneTabs()).toHaveLength(4);
    store().openTabBeside(OTHER_VIEW_A, "a", { ratio: 0.5 });
    expect(paneTabs()).toHaveLength(4);
    expect(store().parkedLayouts).toEqual([]);
  });

  test("the window's address moving to another chat's tab restores that tab's split", () => {
    store().activateTab("b");
    store().openTabBeside(PREVIEW_B, "b", { ratio: 0.5 });
    store().syncRouteTab({ kind: "chat", path: "/tasks/a", title: "A" });
    expect(shown()).toEqual(["/tasks/a", PREVIEW_A.path]);
  });

  test("a pane moving to a chat that is not open leaves that chat's views behind, and keeps hand-made splits", () => {
    // Window: chat a | its preview. A sidebar link opens chat d in the active tab.
    store().focusPane(paneOf("a"));
    store().syncRouteTab({ kind: "chat", path: "/tasks/d", title: "D" });
    expect(shown()).toEqual(["/tasks/d"]);
    expect(store().tabs.some((tab) => tab.path === PREVIEW_A.path)).toBe(true);

    // A split with another chat, which is no view of d, stays.
    store().dropTab("b", paneOf("a"), "right");
    store().focusPane(paneOf("a"));
    store().syncRouteTab({ kind: "chat", path: "/tasks/e", title: "E" });
    expect(shown()).toEqual(["/tasks/e", "/tasks/b"]);
  });

  test("the same chat on another session keeps its view", () => {
    store().focusPane(paneOf("a"));
    store().syncRouteTab({ kind: "chat", path: "/tasks/a?session=s2", title: "A" });
    // The view moves to the chat's new session with it: a view belongs to a chat by its address, session
    // included, so it would otherwise stop being the chat's own and fall out of its chip.
    expect(shown()).toEqual(["/tasks/a?session=s2", `${PREVIEW_A.path}&session=s2`]);
    const owners = viewTabOwners(store().tabs);
    expect(owners.get(idOf(`${PREVIEW_A.path}&session=s2`))).toBe("a");
  });

  test("a chat moved to another session by its own tab takes its views along", () => {
    const chat = store().tabs.find((tab) => tab.path === "/tasks/a");
    store().navigateTab(chat?.id ?? "", { kind: "chat", path: "/tasks/a?session=s3", title: "A" });
    expect(store().tabs.some((tab) => tab.path === `${PREVIEW_A.path}&session=s3`)).toBe(true);
    expect(viewTabOwners(store().tabs).get(idOf(`${PREVIEW_A.path}&session=s3`))).toBe("a");
  });

  test("so does a move that lands after an await: the views follow the chat to its new session", () => {
    const chat = store().tabs.find((tab) => tab.path === "/tasks/a");
    store().retargetTab(chat?.id ?? "", { kind: "chat", path: "/tasks/a?session=s4", title: "A" });
    expect(viewTabOwners(store().tabs).get(idOf(`${PREVIEW_A.path}&session=s4`))).toBe("a");
  });

  test("parked splits survive a reload; a saved window without any still loads", () => {
    store().activateTab("b");
    const saved = JSON.parse(globalThis.localStorage.getItem(STORAGE_KEYS.studioTabs) ?? "{}");
    expect(saved.state.parkedLayouts).toHaveLength(1);
    delete saved.state.parkedLayouts;
    globalThis.localStorage.setItem(STORAGE_KEYS.studioTabs, JSON.stringify(saved));
    useTabsStore.persist.rehydrate();
    expect(store().parkedLayouts).toEqual([]);
  });

  test("closing a chat closes its views with it", () => {
    store().closeTab("a");
    expect(
      store()
        .tabs.map((tab) => tab.id)
        .sort(),
    ).toEqual(["b", "c"]);
    expect(store().tabs.some((tab) => tab.path === PREVIEW_A.path)).toBe(false);
    expect(store().parkedLayouts).toEqual([]);
  });

  test("closing a chat while its preview has the focus still closes both", () => {
    store().focusPane(paneOf(idOf(PREVIEW_A.path)));
    store().closeTab("a");
    expect(
      store()
        .tabs.map((tab) => tab.id)
        .sort(),
    ).toEqual(["b", "c"]);
  });

  test("closing other tabs keeps the kept chat's views and the split", () => {
    store().closeOtherTabs("a");
    expect(
      store()
        .tabs.map((tab) => tab.path)
        .sort(),
    ).toEqual(["/tasks/a", PREVIEW_A.path].sort());
    expect(shown()).toEqual(["/tasks/a", PREVIEW_A.path]);
  });

  describe("inner tabs: a chat's views share its split", () => {
    const FILES_A = { kind: "file" as const, path: "/tasks/a?view=files&layout=full", title: "Files · A" };

    beforeEach(() => {
      // The chat's split holds Preview; Files is its second view, opened into the same slot.
      store().openTabBeside(FILES_A, "a", { replacePaneId: paneOf(idOf(PREVIEW_A.path)), focus: false });
    });

    test("a second view takes the slot and the first stays one tab over", () => {
      expect(shown()).toEqual(["/tasks/a", FILES_A.path]);
      expect(store().tabs.map((tab) => tab.path)).toContain(PREVIEW_A.path);
    });

    test("switching inner tabs swaps the pane's tab, keeps the pane, and replaces the history entry", () => {
      const slot = paneOf(idOf(FILES_A.path));
      store().switchPaneTab(slot, idOf(PREVIEW_A.path));
      expect(shown()).toEqual(["/tasks/a", PREVIEW_A.path]);
      expect(paneOf(idOf(PREVIEW_A.path))).toBe(slot);
      expect(store().activeTabId).toBe(idOf(PREVIEW_A.path));
      expect(store().activationMode).toBe("replace");
    });

    test("closing the shown inner tab hands the slot to the next one and keeps the split", () => {
      store().closeTab(idOf(FILES_A.path));
      expect(shown()).toEqual(["/tasks/a", PREVIEW_A.path]);
      expect(store().tabs.some((tab) => tab.path === FILES_A.path)).toBe(false);
    });

    test("closing the last inner tab closes the split", () => {
      store().closeTab(idOf(FILES_A.path));
      store().closeTab(idOf(PREVIEW_A.path));
      expect(shown()).toEqual(["/tasks/a"]);
    });

    test("closing the chat's views closes every view and the split, and the chat stays", () => {
      store().closeViews("a");
      expect(store().tabs.some((tab) => tab.path === FILES_A.path || tab.path === PREVIEW_A.path)).toBe(false);
      expect(shown()).toEqual(["/tasks/a"]);
      expect(store().activeTabId).toBe("a");
    });

    test("taking a view's pane out of the window leaves its tab in the strip: closing the pane is not closing the view", () => {
      store().closePane(paneOf(idOf(FILES_A.path)));
      expect(store().tabs.some((tab) => tab.path === FILES_A.path)).toBe(true);
      expect(store().tabs.some((tab) => tab.path === PREVIEW_A.path)).toBe(true);
      expect(shown()).toEqual(["/tasks/a"]);
    });

    test("dragging a view's pane back to the strip keeps the view as an open inner tab", () => {
      const viewPane = paneOf(idOf(FILES_A.path));
      store().unsplitPane(viewPane, 0);
      expect(store().tabs.some((tab) => tab.path === FILES_A.path)).toBe(true);
      expect(shown()).toEqual(["/tasks/a"]);
    });

    test("a chat whose only other tabs are its own views is the last chip, and stays", () => {
      store().closeTab("b");
      store().closeTab("c");
      const before = store().tabs.map((tab) => tab.id);
      store().closeTab("a");
      expect(store().tabs.map((tab) => tab.id)).toEqual(before);
    });

    test("closing the shown view of a split parked with its chat gives the parked pane to the next view", () => {
      store().activateTab("b");
      expect(shown()).toEqual(["/tasks/b"]);
      store().closeTab(idOf(FILES_A.path));
      store().activateTab("a");
      expect(shown()).toEqual(["/tasks/a", PREVIEW_A.path]);
    });

    test("a closed view's neighbour is a chat, never another chat's view", () => {
      store().activateTab("b");
      store().openTabBeside({ ...PREVIEW_A, path: "/tasks/b?view=preview&layout=full" }, "b", { focus: false });
      store().focusPane(paneOf(idOf("/tasks/b?view=preview&layout=full")));
      store().closeTab(idOf("/tasks/b?view=preview&layout=full"));
      expect(
        store()
          .tabs.find((tab) => tab.id === store().activeTabId)
          ?.path.startsWith("/tasks/"),
      ).toBe(true);
      expect(shown().every((path) => !path.includes("layout=full") || path.startsWith("/tasks/a"))).toBe(true);
    });

    test("a view opened fullscreen is a tab of its own: closing it returns to the chat and its split", () => {
      const standalone = { ...PREVIEW_A, path: `${PREVIEW_A.path}&standalone=1`, openedFrom: "a" };
      store().openTab(standalone);
      expect(shown()).toEqual([standalone.path]);
      store().closeTab(idOf(standalone.path));
      expect(store().activeTabId).toBe("a");
      expect(shown()).toEqual(["/tasks/a", FILES_A.path]);
    });
  });

  test("a tab opened from another sits right after its opener, and after what that opener opened before", () => {
    const strip = () =>
      store()
        .tabs.filter((tab) => !tab.path.includes("layout=full") || tab.path.includes("standalone"))
        .map((tab) => tab.path);
    store().openTab({ ...PREVIEW_A, path: `${PREVIEW_A.path}&standalone=1`, openedFrom: "a" });
    expect(strip().slice(0, 3)).toEqual(["/tasks/a", `${PREVIEW_A.path}&standalone=1`, "/tasks/b"]);
    store().openTab({
      kind: "preview",
      path: "/tasks/a?view=files&layout=full&standalone=1",
      title: "F",
      openedFrom: "a",
    });
    expect(strip().slice(0, 4)).toEqual([
      "/tasks/a",
      `${PREVIEW_A.path}&standalone=1`,
      "/tasks/a?view=files&layout=full&standalone=1",
      "/tasks/b",
    ]);
    // With no opener, or one that is gone, a tab goes last, as before.
    store().openTab({ kind: "chat", path: "/tasks/zzz", title: "Z", openedFrom: "gone" });
    expect(store().tabs[store().tabs.length - 1]?.path).toBe("/tasks/zzz");
  });
});
