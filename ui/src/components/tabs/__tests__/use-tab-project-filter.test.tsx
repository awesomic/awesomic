import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ApiError } from "../../../api/client";
import type { TaskDetail } from "../../../api/tasks";
import * as tasksModule from "../../../api/tasks";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OLD_CHAT = "0b6f3d2e-6a1c-4c55-9a51-3f1f6c1a0001";
const GONE_CHAT = "0b6f3d2e-6a1c-4c55-9a51-3f1f6c1a0002";
const RECENT_CHAT = "0b6f3d2e-6a1c-4c55-9a51-3f1f6c1a0003";

let answers: Record<string, () => Promise<TaskDetail>> = {};
const fetchTaskDetail = mock((taskId: string) => {
  const answer = answers[taskId];
  if (!answer) return Promise.reject(new Error(`unexpected lookup ${taskId}`));
  return answer();
});
const realTasksModule = { ...tasksModule };
mock.module("../../../api/tasks", () => ({ ...realTasksModule, fetchTaskDetail }));

const { useTabsStore } = await import("../../../stores/tabs-store");
const { useTaskStore } = await import("../../../stores/task-store");
const { useTabTaskProjects } = await import("../../../stores/tab-task-projects");
const { useTabProjectFilter } = await import("../use-tab-project-filter");

const detail = (projectId: string | null) => async () => ({ projectId }) as TaskDetail;

let root: Root | null = null;
let shown: string[] = [];

function Strip() {
  const tabs = useTabsStore((state) => state.tabs);
  const allChips = tabs.map((tab) => ({ tab }));
  const { chips } = useTabProjectFilter(tabs, allChips, useTabsStore.getState().activeTabId);
  shown = chips.map(({ tab }) => tab.path);
  return null;
}

async function mount() {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root?.render(<Strip />);
    await Promise.resolve();
  });
}

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

function openTabs(paths: string[], activePath: string) {
  const tabs = paths.map((path, index) => ({ id: `t${index}`, kind: "chat" as const, path, title: path }));
  useTabsStore.setState({
    tabs,
    activeTabId: tabs.find((tab) => tab.path === activePath)?.id ?? null,
    projectFilter: null,
    routePath: null,
  });
}

describe("useTabProjectFilter", () => {
  beforeEach(() => {
    globalThis.localStorage.clear();
    answers = {};
    fetchTaskDetail.mockClear();
    useTabTaskProjects.getState().reset();
    useTaskStore.setState({ tasks: [] });
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = null;
  });

  test("after a reload, a chat older than the cached task page still joins its project", async () => {
    useTaskStore.setState({ tasks: [{ id: RECENT_CHAT, projectId: "p2" }] as never });
    openTabs([`/tasks/${RECENT_CHAT}`, `/tasks/${OLD_CHAT}`, "/board"], "/board");
    answers[OLD_CHAT] = detail("p1");
    useTabsStore.setState({ projectFilter: "p1" });
    await mount();
    await settle();
    expect(fetchTaskDetail.mock.calls.map(([id]) => id)).toEqual([OLD_CHAT]);
    expect(useTabsStore.getState().projectFilter).toBe("p1");
    expect(shown).toEqual([`/tasks/${OLD_CHAT}`, "/board"]);
    expect(useTabsStore.getState().shownChips).toEqual(["t1", "t2"]);
    expect(useTabsStore.getState().chooseProjectFilter("p1", new Map([["t1", "p1"]]))).toBe(true);
    expect(useTabsStore.getState().activeTabId).toBe("t1");
  });

  test("a filter waits while a chat's project is unknown, then clears once no tab is left in it", async () => {
    openTabs([`/tasks/${OLD_CHAT}`], `/tasks/${OLD_CHAT}`);
    let answer: (value: TaskDetail) => void = () => {};
    answers[OLD_CHAT] = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    useTabsStore.setState({ projectFilter: "p9" });
    await mount();
    await settle();
    expect(useTabsStore.getState().projectFilter).toBe("p9");
    await act(async () => answer({ projectId: "p1" } as TaskDetail));
    await settle();
    expect(useTabsStore.getState().projectFilter).toBeNull();
    expect(shown).toEqual([`/tasks/${OLD_CHAT}`]);
  });

  test("a deleted chat counts as no project; a failed lookup stays unknown and is asked again", async () => {
    openTabs([`/tasks/${GONE_CHAT}`, `/tasks/${OLD_CHAT}`], `/tasks/${GONE_CHAT}`);
    answers[GONE_CHAT] = () => Promise.reject(new ApiError({ status: 404 }));
    answers[OLD_CHAT] = () => Promise.reject(new Error("offline"));
    await mount();
    await settle();
    expect(useTabTaskProjects.getState().projects).toEqual({ [GONE_CHAT]: null });
    expect(useTabTaskProjects.getState().failed).toEqual([OLD_CHAT]);
    const tabsBefore = useTabsStore.getState().tabs;
    answers[OLD_CHAT] = detail("p1");
    await act(async () => {
      window.dispatchEvent(new window.Event("focus"));
    });
    await settle();
    expect(useTabsStore.getState().tabs).toBe(tabsBefore);
    expect(useTabTaskProjects.getState().projects).toEqual({ [GONE_CHAT]: null, [OLD_CHAT]: "p1" });
    expect(useTabTaskProjects.getState().failed).toEqual([]);
    expect(fetchTaskDetail).toHaveBeenCalledTimes(3);
  });

  test("a malformed address saved as a background tab does not break the strip after a reload", async () => {
    openTabs([`/tasks/${RECENT_CHAT}`, "/projects/%", "/tasks/%"], `/tasks/${RECENT_CHAT}`);
    useTaskStore.setState({ tasks: [{ id: RECENT_CHAT, projectId: "p2" }] as never });
    const saved = globalThis.localStorage.getItem("somic.studio_tabs");
    useTabsStore.setState({ tabs: [], activeTabId: null });
    globalThis.localStorage.setItem("somic.studio_tabs", saved ?? "{}");
    await useTabsStore.persist.rehydrate();
    expect(useTabsStore.getState().tabs.map((tab) => tab.path)).toEqual([
      `/tasks/${RECENT_CHAT}`,
      "/projects/%",
      "/tasks/%",
    ]);
    useTabsStore.setState({ projectFilter: "p2" });
    await mount();
    await settle();
    expect(shown).toEqual([`/tasks/${RECENT_CHAT}`]);
    expect(fetchTaskDetail).not.toHaveBeenCalled();
  });
});
