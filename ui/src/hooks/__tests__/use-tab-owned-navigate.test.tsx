import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { useTabsStore } from "../../stores/tabs-store";
import { useTaskStore } from "../../stores/task-store";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import { useTabOwnedNavigate } from "../use-tab-owned-navigate";
import { useTabRouteSync } from "../use-tab-route-sync";

installStoragePolyfills();
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let begin: (() => (to: string) => void) | null = null;
let currentPath = "";
let goBack: (() => void) | null = null;

function Harness() {
  useTabRouteSync();
  begin = useTabOwnedNavigate();
  currentPath = useLocation().pathname;
  const navigate = useNavigate();
  goBack = () => navigate(-1);
  return null;
}

async function render(path: string, previous: string[] = []): Promise<void> {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
  root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={[...previous, path]} initialIndex={previous.length}>
        <Harness />
      </MemoryRouter>,
    );
    await Promise.resolve();
  });
}

describe("tab-owned navigation across an await", () => {
  beforeEach(() => {
    globalThis.localStorage.clear();
    useTabsStore.setState({ tabs: [], activeTabId: null, activationSeq: 0, layout: null, focusedPaneId: null });
    useTaskStore.setState({ tasks: [{ id: "new-id", title: "test" } as never] });
  });
  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    begin = null;
  });

  // The invariant: an async action's destination belongs to the tab it started
  // in, whatever the user activates while the request is in flight.
  test("lands the result in the submitting tab, not the one activated during the await", async () => {
    await render("/new");
    const source = useTabsStore.getState().activeTabId;
    await act(async () => {
      useTabsStore.getState().openTab({ kind: "chat", path: "/tasks/other", title: "Other chat" });
      await Promise.resolve();
    });
    const other = useTabsStore.getState().activeTabId;

    await act(async () => {
      useTabsStore.getState().activateTab(source as string);
      await Promise.resolve();
    });

    // Submit begins here, before the await.
    const navigate = begin?.();

    // The user switches tabs while the request is in flight.
    await act(async () => {
      useTabsStore.getState().activateTab(other as string);
      await Promise.resolve();
    });

    // The request resolves.
    await act(async () => {
      navigate?.("/tasks/new-id");
      await Promise.resolve();
    });

    const tabs = useTabsStore.getState().tabs;
    expect(tabs.find((tab) => tab.id === source)).toMatchObject({ path: "/tasks/new-id", title: "test" });
    expect(tabs.find((tab) => tab.id === other)).toMatchObject({ path: "/tasks/other", title: "Other chat" });
    expect(tabs).toHaveLength(2);
  });

  test("opens a tab when the submitting tab was closed during the await", async () => {
    await render("/new");
    const source = useTabsStore.getState().activeTabId;
    await act(async () => {
      useTabsStore.getState().openTab({ kind: "chat", path: "/tasks/other", title: "Other chat" });
      await Promise.resolve();
    });
    await act(async () => {
      useTabsStore.getState().activateTab(source as string);
      await Promise.resolve();
    });

    const navigate = begin?.();

    await act(async () => {
      useTabsStore.getState().closeTab(source as string);
      await Promise.resolve();
    });
    await act(async () => {
      navigate?.("/tasks/new-id");
      await Promise.resolve();
    });

    expect(useTabsStore.getState().tabs.find((tab) => tab.path === "/tasks/new-id")).toBeDefined();
  });

  // Back from a chat the user just created must leave the chat: a second entry
  // for the same path made the first Back a no-op (a white screen on iPhone,
  // where the edge swipe had already slid the chat away).
  test("lands with exactly one new entry, so Back returns to where the work began", async () => {
    await render("/projects/p1", ["/recents"]);
    const navigate = begin?.();

    await act(async () => {
      navigate?.("/tasks/new-id");
      await Promise.resolve();
    });
    expect(currentPath).toBe("/tasks/new-id");

    await act(async () => {
      goBack?.();
      await Promise.resolve();
    });
    expect(currentPath).toBe("/projects/p1");
  });

  test("replaces the spent /new composer, so Back from the new chat returns to Recents", async () => {
    await render("/new", ["/recents"]);
    const navigate = begin?.();

    await act(async () => {
      navigate?.("/tasks/new-id");
      await Promise.resolve();
    });
    expect(currentPath).toBe("/tasks/new-id");

    await act(async () => {
      goBack?.();
      await Promise.resolve();
    });
    expect(currentPath).toBe("/recents");
  });

  test("keeps Recents in history, so Back from a chat started there returns to it", async () => {
    await render("/recents", ["/projects"]);
    const navigate = begin?.();

    await act(async () => {
      navigate?.("/tasks/new-id");
      await Promise.resolve();
    });
    expect(currentPath).toBe("/tasks/new-id");

    await act(async () => {
      goBack?.();
      await Promise.resolve();
    });
    expect(currentPath).toBe("/recents");
  });
});
