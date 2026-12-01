import { beforeEach, describe, expect, test } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import { useChatViewsStore } from "../chat-views-store";
import { closeOtherChatTabs } from "../close-chat-tabs";
import {
  chipsShownUnderFilter,
  DRAFT_KEY,
  NO_PROJECT_KEY,
  projectFilterIsStale,
  projectKeyForPath,
} from "../tab-project-filter";
import { useTabsStore } from "../tabs-store";

installStoragePolyfills();

const state = () => useTabsStore.getState();
const paths = () => state().tabs.map((tab) => tab.path);
const PROJECT_OF: Record<string, string | null> = { a1: "p1", b1: "p2", n1: null };
const keyOf = (path: string) => projectKeyForPath(path, (id) => (id in PROJECT_OF ? PROJECT_OF[id] : undefined));

function reset() {
  globalThis.localStorage.clear();
  useTabsStore.setState({
    tabs: [],
    activeTabId: null,
    activationSeq: 0,
    layout: null,
    focusedPaneId: null,
    parkedLayouts: [],
    projectFilter: null,
    routePath: null,
    shownChips: null,
  });
}

const arrive = (path: string) => state().noteRouteProject(path, keyOf(path));

describe("tab project filter", () => {
  beforeEach(reset);

  test("a tab's project comes from its page or its chat; an unsent chat and other pages are set apart", () => {
    expect(keyOf("/projects/p9/files")).toBe("p9");
    expect(keyOf("/tasks/a1?view=preview&layout=full")).toBe("p1");
    expect(keyOf("/tasks/n1")).toBe(NO_PROJECT_KEY);
    expect(keyOf("/board")).toBe(NO_PROJECT_KEY);
    expect(keyOf("/explore")).toBe(DRAFT_KEY);
    expect(keyOf("/tasks/unknown")).toBeUndefined();
  });

  test("a malformed address never throws: its raw segment stands in for the project or the chat", () => {
    expect(keyOf("/projects/%")).toBe("%");
    expect(keyOf("/projects/%E0%A4%A/files")).toBe("%E0%A4%A");
    expect(projectKeyForPath("/tasks/%", (id) => (id === "%" ? "p1" : undefined))).toBe("p1");
    expect(keyOf("/inbox/%zz")).toBeUndefined();
  });

  test("starts on All projects; opening another project's chat resets the filter, staying put or leaving for a page keeps it", () => {
    expect(state().projectFilter).toBeNull();
    arrive("/tasks/a1");
    state().setProjectFilter("p1");
    arrive("/tasks/a1");
    arrive("/board");
    arrive("/explore");
    arrive("/tasks/unknown");
    expect(state().projectFilter).toBe("p1");
    state().noteRouteProject("/tasks/unknown", "p2");
    expect(state().projectFilter).toBeNull();
    state().setProjectFilter("p1");
    arrive("/tasks/b1");
    expect(state().projectFilter).toBeNull();
  });

  test("the filter survives a reload", () => {
    state().setProjectFilter("p1");
    const saved = globalThis.localStorage.getItem("somic.studio_tabs");
    reset();
    globalThis.localStorage.setItem("somic.studio_tabs", saved ?? "{}");
    useTabsStore.persist.rehydrate();
    expect(state().projectFilter).toBe("p1");
  });

  test("the last tab under a filter still closes while the window has other tabs", () => {
    state().openTab({ kind: "chat", path: "/tasks/a1" });
    state().openTab({ kind: "chat", path: "/tasks/b1" });
    state().setProjectFilter("p1");
    state().activateTab(state().tabs[0]?.id ?? "");
    state().closeTab(state().tabs[0]?.id ?? "");
    expect(paths()).toEqual(["/tasks/b1"]);
  });

  test("closing the active tab under a filter moves to the next tab of that project, not a hidden one", () => {
    state().openTab({ kind: "chat", path: "/tasks/a1" });
    state().openTab({ kind: "chat", path: "/tasks/b1" });
    state().openTab({ kind: "chat", path: "/tasks/a2" });
    const [a1, , a2] = state().tabs.map((tab) => tab.id);
    const active = () => state().tabs.find((tab) => tab.id === state().activeTabId)?.path;
    state().setProjectFilter("p1");
    state().setShownChips([a1 ?? "", a2 ?? ""]);
    state().activateTab(a1 ?? "");
    state().closeTab(a1 ?? "");
    expect(active()).toBe("/tasks/a2");
    state().setShownChips([a2 ?? ""]);
    state().closeTab(a2 ?? "");
    expect(active()).toBe("/tasks/b1");
  });

  test("Close other tabs under a filter closes only the other tabs on show; hidden tabs stay", async () => {
    state().openTab({ kind: "chat", path: "/tasks/a1" });
    state().openTab({ kind: "chat", path: "/tasks/b1" });
    state().openTab({ kind: "chat", path: "/tasks/a2" });
    const [a1, , a2] = state().tabs.map((tab) => tab.id);
    state().setProjectFilter("p1");
    state().setShownChips([a1 ?? "", a2 ?? ""]);
    await closeOtherChatTabs(a1 ?? "");
    expect(paths()).toEqual(["/tasks/a1", "/tasks/b1"]);
    expect(state().activeTabId).toBe(a1 ?? "");
    state().setShownChips(null);
    await closeOtherChatTabs(a1 ?? "");
    expect(paths()).toEqual(["/tasks/a1"]);
  });

  test("Close other tabs closes exactly the tabs approved before the wait, whatever the filter turns to meanwhile", async () => {
    const view = (id: string, chat: string) => ({
      id,
      kind: "preview" as const,
      path: `/tasks/${chat}?view=preview&layout=full`,
      title: id,
    });
    useTabsStore.setState({
      tabs: [
        { id: "a1", kind: "chat", path: "/tasks/a1", title: "A1" },
        { id: "b1", kind: "chat", path: "/tasks/b1", title: "B1" },
        { id: "a2", kind: "chat", path: "/tasks/a2", title: "A2" },
        view("view-a2", "a2"),
        view("view-b1", "b1"),
      ],
      activeTabId: "a1",
      projectFilter: "p1",
      shownChips: ["a1", "a2"],
    });
    let approve: (ok: boolean) => void = () => {};
    let hiddenAsked = 0;
    useChatViewsStore.setState({
      leaveChecks: {
        "view-a2": () =>
          new Promise<boolean>((resolve) => {
            approve = resolve;
          }),
        "view-b1": async () => {
          hiddenAsked += 1;
          return false;
        },
      },
    });
    const closing = closeOtherChatTabs("a1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    state().setProjectFilter(null);
    state().setShownChips(null);
    approve(true);
    await closing;
    expect(hiddenAsked).toBe(0);
    expect(state().tabs.map((tab) => tab.id)).toEqual(["a1", "b1", "view-b1"]);
    useChatViewsStore.setState({ leaveChecks: {} });
  });

  test("a view opened in a closing chat during the wait is asked too, and its refusal keeps everything", async () => {
    useTabsStore.setState({
      tabs: [
        { id: "a1", kind: "chat", path: "/tasks/a1", title: "A1" },
        { id: "a2", kind: "chat", path: "/tasks/a2", title: "A2" },
      ],
      activeTabId: "a1",
      shownChips: null,
    });
    let approve: (ok: boolean) => void = () => {};
    useChatViewsStore.setState({
      leaveChecks: {
        a2: () =>
          new Promise<boolean>((resolve) => {
            approve = resolve;
          }),
        "late-view": async () => false,
      },
    });
    const closing = closeOtherChatTabs("a1");
    useTabsStore.setState({
      tabs: [
        ...state().tabs,
        { id: "late-view", kind: "preview", path: "/tasks/a2?view=files&layout=full", title: "Files" },
      ],
    });
    approve(true);
    await closing;
    expect(state().tabs.map((tab) => tab.id)).toEqual(["a1", "a2", "late-view"]);
    useChatViewsStore.setState({ leaveChecks: {} });
  });

  test("without a filter, closing the active tab still moves to its strip neighbour", () => {
    state().openTab({ kind: "chat", path: "/tasks/a1" });
    state().openTab({ kind: "chat", path: "/tasks/b1" });
    state().openTab({ kind: "chat", path: "/tasks/a2" });
    state().activateTab(state().tabs[0]?.id ?? "");
    state().closeTab(state().tabs[0]?.id ?? "");
    expect(state().tabs.find((tab) => tab.id === state().activeTabId)?.path).toBe("/tasks/b1");
  });

  test("a filter whose project has no tab left is stale, unless some tab's project is still unknown", () => {
    expect(projectFilterIsStale("p1", ["p2", NO_PROJECT_KEY, DRAFT_KEY])).toBe(true);
    expect(projectFilterIsStale("p1", ["p1", "p2"])).toBe(false);
    expect(projectFilterIsStale("p1", ["p2", undefined])).toBe(false);
    expect(projectFilterIsStale(null, ["p2"])).toBe(false);
  });

  test("picking a project jumps to its first tab when the active tab belongs elsewhere", () => {
    state().openTab({ kind: "chat", path: "/tasks/b1" });
    state().openTab({ kind: "chat", path: "/tasks/a1" });
    state().openTab({ kind: "chat", path: "/tasks/a2" });
    state().openTab({ kind: "chat", path: "/tasks/c1" });
    const keys = new Map(state().tabs.map((tab) => [tab.id, keyOf(tab.path) ?? ""] as const));
    keys.set(state().tabs[2]?.id ?? "", "p1");
    keys.set(state().tabs[3]?.id ?? "", "p3");
    const active = () => state().tabs.find((tab) => tab.id === state().activeTabId)?.path;

    expect(state().chooseProjectFilter("p1", keys)).toBe(true);
    expect(state().projectFilter).toBe("p1");
    expect(active()).toBe("/tasks/a1");

    state().activateTab(state().tabs[2]?.id ?? "");
    state().chooseProjectFilter("p1", keys);
    expect(active()).toBe("/tasks/a2");

    state().chooseProjectFilter(null, keys);
    expect(state().projectFilter).toBeNull();
    expect(active()).toBe("/tasks/a2");

    expect(state().chooseProjectFilter("p9", keys)).toBe(false);
    expect(state().projectFilter).toBe("p9");
    expect(active()).toBe("/tasks/a2");
  });

  test("under a filter the strip shows only that project's tabs, plus the tab you are on", () => {
    const keys = new Map([
      ["a1", "p1"],
      ["b1", "p2"],
      ["draft", DRAFT_KEY],
      ["home", NO_PROJECT_KEY],
    ]);
    const chipIds = ["a1", "b1", "draft", "home"];
    expect([...chipsShownUnderFilter({ chipIds, keys, filter: "p1", activeChip: "a1" })]).toEqual(["a1"]);
    expect([...chipsShownUnderFilter({ chipIds, keys, filter: "p1", activeChip: "home" })]).toEqual(["a1", "home"]);
    expect(chipsShownUnderFilter({ chipIds, keys, filter: null, activeChip: null }).size).toBe(4);
  });
});
