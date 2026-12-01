import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation, useNavigate, useNavigationType } from "react-router-dom";
import { PaneRoutes } from "../../components/tabs/pane-router";
import { panesOf } from "../../stores/tabs-layout";
import { useTabsStore } from "../../stores/tabs-store";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import { useTabOwnedNavigate } from "../use-tab-owned-navigate";
import { useTabRouteSync } from "../use-tab-route-sync";

installStoragePolyfills();
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let begin: (() => (to: string) => void) | null = null;
let windowPath = "";
let panePath = "";
let paneNavigationType = "";
let windowNavigate: ((to: string) => void) | null = null;

function WindowProbe() {
  useTabRouteSync();
  windowPath = useLocation().pathname;
  const navigate = useNavigate();
  windowNavigate = (to) => navigate(to);
  return null;
}

/** The page inside pane B: it submits work that lands after an await. */
function PanePage() {
  begin = useTabOwnedNavigate();
  panePath = useLocation().pathname;
  paneNavigationType = useNavigationType();
  return null;
}

const PANE_ROUTES = [{ path: "*", element: <PanePage /> }];

/** Chat A focused on the left, the composer in pane B on the right. */
function seedSplit() {
  useTabsStore.setState({
    tabs: [
      { id: "a", kind: "chat", path: "/tasks/a", title: "A" },
      { id: "b", kind: "chat", path: "/new", title: "New" },
    ],
    activeTabId: null,
    activationSeq: 0,
    layout: null,
    focusedPaneId: null,
  });
  useTabsStore.getState().activateTab("a");
  const focused = useTabsStore.getState().focusedPaneId as string;
  useTabsStore.getState().dropTab("b", focused, "right");
  useTabsStore.getState().focusPane(focused);
}

async function render(): Promise<void> {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
  root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  const paneB = panesOf(useTabsStore.getState().layout).find((pane) => pane.tabId === "b");
  const tabB = useTabsStore.getState().tabs.find((tab) => tab.id === "b");
  if (!paneB || !tabB) throw new Error("expected pane B");
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={["/tasks/a"]}>
        <WindowProbe />
        <PaneRoutes
          routes={PANE_ROUTES}
          tab={tabB}
          paneId={paneB.id}
          focused={false}
          windowLocation={null}
          windowNavigationType={"POP" as never}
        />
      </MemoryRouter>,
    );
    await Promise.resolve();
  });
}

/** The focused pane follows the window: its page sees the window's location and how it got there. */
function FocusedPane({ tab, paneId }: { tab: Parameters<typeof PaneRoutes>[0]["tab"]; paneId: string }) {
  return (
    <PaneRoutes
      routes={PANE_ROUTES}
      tab={tab}
      paneId={paneId}
      focused
      windowLocation={useLocation()}
      windowNavigationType={useNavigationType()}
    />
  );
}

describe("the focused pane", () => {
  beforeEach(() => {
    globalThis.localStorage.clear();
    seedSplit();
  });
  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
  });

  test("passes the window's navigation type through, so a push reads as a push", async () => {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
    root = createRoot(document.getElementById("root") as unknown as HTMLElement);
    const tabA = useTabsStore.getState().tabs.find((tab) => tab.id === "a");
    const paneA = panesOf(useTabsStore.getState().layout).find((pane) => pane.tabId === "a");
    if (!tabA || !paneA) throw new Error("expected pane A");
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/tasks/a"]}>
          <WindowProbe />
          <FocusedPane tab={tabA} paneId={paneA.id} />
        </MemoryRouter>,
      );
      await Promise.resolve();
    });
    expect(paneNavigationType).toBe("POP");

    await act(async () => {
      windowNavigate?.("/tasks/a2");
      await Promise.resolve();
    });

    expect(panePath).toBe("/tasks/a2");
    expect(paneNavigationType).toBe("PUSH");
  });
});

describe("tab-owned navigation from a pane", () => {
  beforeEach(() => {
    globalThis.localStorage.clear();
    seedSplit();
  });
  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    begin = null;
  });

  test("the pane reads its own tab's address, not the window's", async () => {
    await render();
    expect(windowPath).toBe("/tasks/a");
    expect(panePath).toBe("/new");
  });

  test("a result for a pane still on screen lands there without taking focus or the window", async () => {
    await render();
    const navigate = begin?.();
    await act(async () => {
      navigate?.("/tasks/created");
      await Promise.resolve();
    });

    expect(useTabsStore.getState().tabs.find((tab) => tab.id === "b")?.path).toBe("/tasks/created");
    expect(useTabsStore.getState().activeTabId).toBe("a");
    expect(windowPath).toBe("/tasks/a");
  });

  test("a result whose tab was closed during the await still surfaces in a tab of its own", async () => {
    await render();
    const navigate = begin?.();
    await act(async () => {
      useTabsStore.getState().closeTab("b");
      await Promise.resolve();
    });
    await act(async () => {
      navigate?.("/tasks/created");
      await Promise.resolve();
    });

    expect(useTabsStore.getState().tabs.some((tab) => tab.path === "/tasks/created")).toBe(true);
  });
});
