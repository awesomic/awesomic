import { beforeEach, describe, expect, test } from "bun:test";
import { browserTabPath } from "../../lib/browser-contract";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import { registerTabCloseGuard, type TabDescriptor, useTabsStore } from "../tabs-store";

installStoragePolyfills();

const P = "11111111-1111-4111-8111-111111111111";
const T = "22222222-2222-4222-8222-222222222222";
const T2 = "33333333-3333-4333-8333-333333333333";

function reset() {
  useTabsStore.setState({ tabs: [], activeTabId: null, activationSeq: 0, layout: null, focusedPaneId: null });
}

describe("browser tabs in the tab store", () => {
  beforeEach(() => {
    globalThis.localStorage.clear();
    reset();
  });

  test("admits only the exact /projects/<uuid>/browser/<uuid> address", () => {
    const { openTab } = useTabsStore.getState();
    for (const path of [
      `/projects/${P}/browser/${T}?url=https://evil.example`,
      `/projects/${P}/browser/new`,
      `/projects/not-a-uuid/browser/${T}`,
      `/projects/${P}/browser/${T}/extra`,
      `/projects/ABCDEF12-1111-4111-8111-111111111111/browser/${T}`,
      `/browser/${T}`,
    ]) {
      openTab({ kind: "browser", path });
    }
    expect(useTabsStore.getState().tabs).toEqual([]);
    openTab({ kind: "browser", path: browserTabPath(P, T) });
    expect(useTabsStore.getState().tabs).toHaveLength(1);
    expect(useTabsStore.getState().tabs[0]).toMatchObject({ kind: "browser", title: "New tab" });
  });

  test("a persisted browser tab with a bad address is dropped on load", async () => {
    localStorage.setItem(
      "somic.studio_tabs",
      JSON.stringify({
        state: {
          tabs: [
            { id: "a", kind: "browser", path: browserTabPath(P, T), title: "GitHub" },
            { id: "b", kind: "browser", path: `/projects/${P}/browser/${T}?x=1`, title: "Bad" },
          ],
          activeTabId: "a",
        },
        version: 0,
      }),
    );
    await useTabsStore.persist.rehydrate();
    expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(["a"]);
  });

  test("keepActive adds a tab without taking the window, even as the first tab", () => {
    const { openTab } = useTabsStore.getState();
    openTab({ kind: "browser", path: browserTabPath(P, T) }, { background: true, keepActive: true });
    let state = useTabsStore.getState();
    expect(state.tabs).toHaveLength(1);
    expect(state.activeTabId).toBeNull();
    expect(state.activationSeq).toBe(0);

    // The window's own route then joins the strip and becomes active; the agent's tab stays.
    state.syncRouteTab({ kind: "chat", path: "/tasks/a", title: "Chat" });
    state = useTabsStore.getState();
    expect(state.tabs.map((tab) => tab.path)).toEqual([browserTabPath(P, T), "/tasks/a"]);
    expect(state.tabs.find((tab) => tab.id === state.activeTabId)?.path).toBe("/tasks/a");

    // With a tab open, keepActive leaves it active.
    openTab({ kind: "browser", path: browserTabPath(P, T2) }, { background: true, keepActive: true });
    expect(useTabsStore.getState().activeTabId).toBe(state.activeTabId);
    expect(useTabsStore.getState().tabs).toHaveLength(3);
  });

  test("opening a browser tab that is already open focuses it instead of duplicating", () => {
    const { openTab } = useTabsStore.getState();
    openTab({ kind: "browser", path: browserTabPath(P, T), title: "GitHub" });
    const first = useTabsStore.getState().activeTabId;
    openTab({ kind: "chat", path: "/tasks/a" });
    openTab({ kind: "browser", path: browserTabPath(P, T) });
    expect(useTabsStore.getState().activeTabId).toBe(first);
    expect(useTabsStore.getState().tabs).toHaveLength(2);
  });

  test("retitleTab renames in place", () => {
    useTabsStore.getState().openTab({ kind: "browser", path: browserTabPath(P, T) });
    const id = useTabsStore.getState().activeTabId ?? "";
    useTabsStore.getState().retitleTab(id, "  GitHub  ");
    expect(useTabsStore.getState().tabs[0]?.title).toBe("GitHub");
    useTabsStore.getState().retitleTab(id, "   ");
    expect(useTabsStore.getState().tabs[0]?.title).toBe("GitHub");
  });
});

describe("close guard", () => {
  beforeEach(reset);

  function seedTwo() {
    const { openTab } = useTabsStore.getState();
    openTab({ kind: "chat", path: "/tasks/a" });
    openTab({ kind: "browser", path: browserTabPath(P, T) });
    return useTabsStore.getState().tabs.find((tab) => tab.kind === "browser") as TabDescriptor;
  }

  test("a guarded close can be held for a confirm, then goes through when confirmed", () => {
    const asked: string[] = [];
    const closed: string[] = [];
    const unregister = registerTabCloseGuard("browser", {
      shouldConfirm: () => true,
      confirm: (tab) => asked.push(tab.id),
      closed: (tab) => closed.push(tab.id),
    });
    const browserTab = seedTwo();
    useTabsStore.getState().closeTab(browserTab.id);
    expect(asked).toEqual([browserTab.id]);
    expect(useTabsStore.getState().tabs).toHaveLength(2);
    expect(closed).toEqual([]);

    useTabsStore.getState().closeTab(browserTab.id, { confirmed: true });
    expect(useTabsStore.getState().tabs).toHaveLength(1);
    expect(closed).toEqual([browserTab.id]);
    unregister();
  });

  test("an unguarded close notifies the guard once, and the last tab never closes", () => {
    const closed: string[] = [];
    const unregister = registerTabCloseGuard("browser", {
      shouldConfirm: () => false,
      confirm: () => undefined,
      closed: (tab) => closed.push(tab.id),
    });
    const browserTab = seedTwo();
    useTabsStore.getState().closeTab(browserTab.id);
    expect(closed).toEqual([browserTab.id]);
    const last = useTabsStore.getState().tabs[0];
    if (last) useTabsStore.getState().closeTab(last.id);
    expect(useTabsStore.getState().tabs).toHaveLength(1);
    unregister();
  });

  test("Close other tabs tells the guard about every browser tab it removed", () => {
    const closed: string[] = [];
    const unregister = registerTabCloseGuard("browser", {
      shouldConfirm: () => true,
      confirm: () => undefined,
      closed: (tab) => closed.push(tab.id),
    });
    const browserTab = seedTwo();
    const chat = useTabsStore.getState().tabs.find((tab) => tab.kind === "chat");
    if (chat) useTabsStore.getState().closeOtherTabs(chat.id);
    expect(closed).toEqual([browserTab.id]);
    unregister();
  });

  test("other kinds close without the guard", () => {
    const closed: string[] = [];
    const unregister = registerTabCloseGuard("browser", {
      shouldConfirm: () => true,
      confirm: () => undefined,
      closed: (tab) => closed.push(tab.id),
    });
    seedTwo();
    const chat = useTabsStore.getState().tabs.find((tab) => tab.kind === "chat");
    if (chat) useTabsStore.getState().closeTab(chat.id);
    expect(closed).toEqual([]);
    expect(useTabsStore.getState().tabs.map((tab) => tab.kind)).toEqual(["browser"]);
    unregister();
  });
});
