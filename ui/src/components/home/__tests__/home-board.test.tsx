import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { HomeResponse, HomeTask } from "@/api/home";
import { TooltipProvider } from "@/components/ui";
import { useAuthStore } from "../../../stores/auth-store";
import { HomeBoard, showsHomeEmptyState } from "../home-board";

const EMPTY_PAGE = { items: [] as HomeTask[], total: 0, nextCursor: null };
const EMPTY: HomeResponse["columns"] = { onHold: EMPTY_PAGE, active: EMPTY_PAGE, done: EMPTY_PAGE };

function board(opts: {
  loadFailed: boolean;
  filtered: boolean;
  columns?: HomeResponse["columns"];
  listView?: boolean;
}) {
  return (
    <MemoryRouter>
      <TooltipProvider>
        <HomeBoard
          columns={opts.columns ?? EMPTY}
          {...(opts.listView ? { listView: true } : {})}
          phoneResults={null}
          totals={{ on_hold: 0, active: 0, done: 0 }}
          loading={false}
          loadFailed={opts.loadFailed}
          filtered={opts.filtered}
          taskFilter="all"
          selectedColumn="active"
          loadingMore={{ on_hold: false, active: false, done: false }}
          loadMoreError={{ on_hold: false, active: false, done: false }}
          moveOptions={{}}
          talentHolds={{}}
          pendingTaskId={null}
          onMove={() => undefined}
          onSelectedColumnChange={() => undefined}
          onClearFilters={() => undefined}
          onNewAgent={() => undefined}
          onLoadMore={() => undefined}
          onOpen={() => undefined}
          onToggleRead={() => undefined}
          onOpenPreviousWorkspace={() => undefined}
          onRefresh={() => undefined}
        />
      </TooltipProvider>
    </MemoryRouter>
  );
}
function render(opts: { loadFailed: boolean; filtered: boolean }): string {
  return renderToStaticMarkup(board(opts));
}

describe("HomeBoard empty states", () => {
  test("a board that never loaded claims neither 'no tasks' nor 'no matches'", () => {
    for (const filtered of [false, true]) {
      const html = render({ loadFailed: true, filtered });
      expect(html).not.toContain("Nothing here yet");
      expect(html).not.toContain("No tasks found");
    }
  });

  test("a board that loaded empty still says so, with or without filters", () => {
    expect(render({ loadFailed: false, filtered: false })).toContain("Nothing here yet");
    expect(render({ loadFailed: false, filtered: true })).toContain("No tasks found");
  });

  test("the empty state offers New task for any kind of task, not only AI tasks", () => {
    const html = render({ loadFailed: false, filtered: false });
    expect(html).toContain("New task");
    expect(html).not.toContain("AI task");
  });

  test("the board shows 'Nothing here yet' exactly when showsHomeEmptyState says so", () => {
    for (const loadFailed of [false, true]) {
      for (const filtered of [false, true]) {
        const state = { loading: false, loadFailed, filtered, columns: EMPTY };
        expect(render({ loadFailed, filtered }).includes("Nothing here yet")).toBe(showsHomeEmptyState(state));
      }
    }
  });
});

describe("showsHomeEmptyState", () => {
  const base = { loading: false, loadFailed: false, filtered: false, columns: EMPTY };

  test("is true only for a loaded, unfiltered board with no tasks", () => {
    expect(showsHomeEmptyState(base)).toBe(true);
    expect(showsHomeEmptyState({ ...base, loading: true })).toBe(false);
    expect(showsHomeEmptyState({ ...base, loadFailed: true })).toBe(false);
    expect(showsHomeEmptyState({ ...base, filtered: true })).toBe(false);
  });

  test("is false once any column has a task", () => {
    const task = { id: "t1" } as HomeTask;
    const columns = { ...EMPTY, active: { items: [task], total: 1, nextCursor: null } };
    expect(showsHomeEmptyState({ ...base, columns })).toBe(false);
  });
});

test("an empty board shows one empty state, with no empty columns and no banner, on either board", async () => {
  const beforeAuth = useAuthStore.getState();
  const globals = globalThis as unknown as Record<string, unknown>;
  const original = new Map(["window", "document", "IS_REACT_ACT_ENVIRONMENT"].map((key) => [key, globals[key]]));
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const container = window.document.getElementById("root");
  if (!container) throw Error("No root");
  const root = createRoot(container);
  try {
    for (const enabled of [false, true]) {
      await act(async () =>
        useAuthStore.setState({ user: { id: "user", featureFlags: { chat_v1: enabled }, onboarding: {} } as never }),
      );
      await act(async () => root.render(board({ loadFailed: false, filtered: false })));
      const add = Array.from(container.querySelectorAll("button")).filter(
        (button) => button.textContent?.trim() === "Add task",
      );
      // #4664: one "Nothing here yet" with its New task button; the three empty columns no longer show under it.
      expect(add).toHaveLength(0);
      expect(container.textContent?.match(/Nothing here yet/g)).toHaveLength(1);
      expect(container.textContent).toContain("New task");
      expect(container.textContent).not.toContain("Nothing is on hold");
      // The tasks-board migration banner is retired: it never shows, flag on or off.
      expect(container.textContent).not.toContain("Your board now shows tasks.");
    }
  } finally {
    await act(async () => root.unmount());
    useAuthStore.setState(beforeAuth, true);
    for (const [key, value] of original) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
  }
});

test("leaving the desktop List for phone panes scrolls the chosen column into view", async () => {
  const globals = globalThis as unknown as Record<string, unknown>;
  const original = new Map(["window", "document", "IS_REACT_ACT_ENVIRONMENT"].map((key) => [key, globals[key]]));
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  // Every pane is one phone viewport wide.
  Object.defineProperty(window.HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 390 });
  const container = window.document.getElementById("root");
  if (!container) throw Error("No root");
  const root = createRoot(container);
  const item = {
    id: "t1",
    title: "Task",
    column: "active",
    participants: [],
    children: [],
    hold: null,
  } as unknown as HomeTask;
  const columns = { ...EMPTY, active: { items: [item], total: 1, nextCursor: null } };
  try {
    await act(async () => root.render(board({ loadFailed: false, filtered: false, columns, listView: true })));
    await act(async () => root.render(board({ loadFailed: false, filtered: false, columns })));
    const viewport = container.querySelector<HTMLElement>('[class*="snap-x"]');
    // Active is the second pane; without re-aligning, the panes mount on On hold under the Active tab.
    expect(viewport?.scrollLeft).toBe(390);
  } finally {
    await act(async () => root.unmount());
    for (const [key, value] of original) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
  }
});
