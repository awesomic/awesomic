/**
 * The chat page's project-chats panel orchestration, exercised through the
 * hook itself. The interesting parts are the routing decisions: a cold mobile
 * `?view=chats` deep link must leave for the project page instead of rendering
 * the desktop table on a phone, and the desktop rail entry must toggle the
 * split panel open and closed.
 */

import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

const navigations: unknown[][] = [];
const navigateFn = (...args: unknown[]) => {
  navigations.push(args);
};
mock.module("react-router-dom", () => ({ useNavigate: () => navigateFn }));

const calls: string[] = [];
const fetchProjectTasks = mock(async (_projectId: string) => {});
const storeTasks = [
  { id: "t-old", projectId: "p1", lastActivityAt: "2026-08-01T00:00:00Z", createdAt: "2026-07-01T00:00:00Z" },
  { id: "t-new", projectId: "p1", lastActivityAt: "2026-08-20T00:00:00Z", createdAt: "2026-07-01T00:00:00Z" },
  { id: "t-other", projectId: "p2", lastActivityAt: "2026-08-30T00:00:00Z", createdAt: "2026-07-01T00:00:00Z" },
];
mock.module("@/stores/task-store", () => ({
  useTaskStore: (selector: (state: unknown) => unknown) =>
    selector({ tasks: storeTasks, loading: true, fetchProjectTasks }),
}));
mock.module("@/stores/project-store", () => ({
  useProjectStore: (selector: (state: unknown) => unknown) =>
    selector({ setActiveProjectId: (id: string) => calls.push(`setActiveProjectId:${id}`) }),
}));
mock.module("@/lib/last-project", () => ({
  rememberLastProject: (id: string | null) => calls.push(`rememberLastProject:${id}`),
}));
// Real implementation, re-registered under its alias so the hook's static
// `@/lib/project-chats` import resolves inside bun test (see the relative-
// import note in agent-v2-route-state.ts).
const realProjectChats = await import("../../../lib/project-chats");
mock.module("@/lib/project-chats", () => realProjectChats);
// The project's whole chat list; `use-project-chats` imports it relatively.
const listProjectTasks = mock(async (_projectId: string) => []);
mock.module("../../../api/projects", () => ({ listProjectTasks }));

const { decideChatsModeRedirect, decideChatsToggle, useProjectChatsPanel } = await import("../use-project-chats-panel");

type HookProps = Parameters<typeof useProjectChatsPanel>[0];
type HookResult = ReturnType<typeof useProjectChatsPanel>;
let latest: HookResult | null = null;
let root: Root | null = null;
let restoreGlobals: (() => void) | null = null;

function Host(props: HookProps) {
  latest = useProjectChatsPanel(props);
  return null;
}

async function mountHook(props: HookProps): Promise<{ rerender: (next: HookProps) => Promise<void> }> {
  const { document, window } = parseHTML('<html><body><div id="root"></div></body></html>');
  const installed = { document, window } as const;
  const saved = Object.fromEntries(
    [...Object.keys(installed), "IS_REACT_ACT_ENVIRONMENT"].map((key) => [
      key,
      (globalThis as Record<string, unknown>)[key],
    ]),
  );
  Object.assign(globalThis, installed, { IS_REACT_ACT_ENVIRONMENT: true });
  restoreGlobals = () => Object.assign(globalThis, saved);

  const container = document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
  await act(async () => {
    root?.render(createElement(Host, props));
  });
  return {
    rerender: async (next: HookProps) => {
      await act(async () => {
        root?.render(createElement(Host, next));
      });
    },
  };
}

const hideSplits: number[] = [];
const modeChanges: string[] = [];
const baseProps: Omit<HookProps, "projectId" | "mode" | "mobileViewport"> = {
  hideSplit: async () => {
    hideSplits.push(1);
  },
  changeMode: async (mode) => {
    modeChanges.push(mode);
  },
};

describe("useProjectChatsPanel", () => {
  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    restoreGlobals?.();
    restoreGlobals = null;
    latest = null;
    navigations.length = 0;
    calls.length = 0;
    fetchProjectTasks.mockClear();
    listProjectTasks.mockClear();
    hideSplits.length = 0;
    modeChanges.length = 0;
  });

  test("a cold mobile ?view=chats leaves for the project page, replacing the entry", async () => {
    await mountHook({ ...baseProps, projectId: "p 1", mode: "chats", mobileViewport: true });
    expect(navigations).toEqual([["/projects/p%201", { replace: true }]]);
    expect(hideSplits).toHaveLength(0);
    expect(modeChanges).toHaveLength(0);
    expect(listProjectTasks).not.toHaveBeenCalled();
  });

  test("a chat opened in chat mode does not read the project's chat list", async () => {
    await mountHook({ ...baseProps, projectId: "p1", mode: "chat", mobileViewport: false });
    expect(listProjectTasks).not.toHaveBeenCalled();
    expect(fetchProjectTasks).not.toHaveBeenCalled();
  });

  test("opening the Chats panel reads the project's chat list once", async () => {
    const { rerender } = await mountHook({ ...baseProps, projectId: "p1", mode: "chat", mobileViewport: false });
    await rerender({ ...baseProps, projectId: "p1", mode: "chats", mobileViewport: false });
    expect(listProjectTasks.mock.calls).toEqual([["p1"]]);
    expect(latest?.panelProps.tasks.map((task) => task.id)).toEqual(["t-new", "t-old"]);
  });

  test("a mobile ?view=chats with no project just closes the split", async () => {
    await mountHook({ ...baseProps, projectId: null, mode: "chats", mobileViewport: true });
    expect(navigations).toHaveLength(0);
    expect(hideSplits).toHaveLength(1);
  });

  test("a direct desktop ?view=chats revalidates that project's chats", async () => {
    await mountHook({ ...baseProps, projectId: "p1", mode: "chats", mobileViewport: false });
    expect(fetchProjectTasks.mock.calls).toEqual([["p1"]]);
    expect(latest?.panelProps.tasks.map((task) => task.id)).toEqual(["t-new", "t-old"]);
  });

  test("the desktop rail entry toggles the panel open, then closed", async () => {
    const { rerender } = await mountHook({ ...baseProps, projectId: "p1", mode: "chat", mobileViewport: false });
    await act(async () => latest?.openProjectChats());
    expect(calls).toEqual(["setActiveProjectId:p1", "rememberLastProject:p1"]);
    expect(modeChanges).toEqual(["chats"]);
    expect(navigations).toHaveLength(0);

    // The panel is open now; the desktop redirect must stay quiet and the
    // same entry must close the split instead of navigating away.
    await rerender({ ...baseProps, projectId: "p1", mode: "chats", mobileViewport: false });
    expect(navigations).toHaveLength(0);
    await act(async () => latest?.openProjectChats());
    expect(hideSplits).toHaveLength(1);
    expect(modeChanges).toEqual(["chats"]);
  });

  test("the mobile entry opens the project page and rows select their chat", async () => {
    await mountHook({ ...baseProps, projectId: "p1", mode: "chat", mobileViewport: true });
    // Phones have no panel, so nothing reads the list there.
    expect(listProjectTasks).not.toHaveBeenCalled();
    expect(latest?.panelProps.loading).toBe(true);
    await act(async () => latest?.openProjectChats());
    expect(navigations).toEqual([["/projects/p1", { viewTransition: true }]]);
    await act(async () => latest?.panelProps.onOpen("task 9"));
    expect(navigations[1]).toEqual(["/tasks/task%209", { viewTransition: true }]);
  });

  test("the pure deciders refuse the cases the hook must ignore", () => {
    expect(decideChatsModeRedirect(false, "chats", "p1")).toEqual({ kind: "none" });
    expect(decideChatsModeRedirect(true, "files", "p1")).toEqual({ kind: "none" });
    expect(decideChatsToggle(false, "chat", null)).toEqual({ kind: "none" });
    expect(decideChatsToggle(false, "files", "p1")).toEqual({ kind: "open-panel" });
  });
});
