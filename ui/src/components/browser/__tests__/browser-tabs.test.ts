import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { toast } from "sonner";
import { BROWSER_AGENT_ACTIVE_WINDOW_MS, browserTabPath, parseBrowserTabPath } from "../../../lib/browser-contract";
import { useTabsStore } from "../../../stores/tabs-store";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import { NEW_TAB_URL } from "../browser-address";
import { useBrowserStore } from "../browser-store";
import {
  installBrowserCloseGuard,
  openBrowserUrl,
  openInsteadOfBrokenBrowserPath,
  openProjectBrowser,
  projectOfBrowserPath,
} from "../browser-tabs";
import { type FetchStub, settle, stubFetch } from "./browser-test-kit";

installStoragePolyfills();

const P = "11111111-1111-4111-8111-111111111111";
const OTHER = "99999999-9999-4999-8999-999999999999";
const T = "22222222-2222-4222-8222-222222222222";
const T2 = "33333333-3333-4333-8333-333333333333";
const CHAT = "/tasks/55555555-5555-4555-8555-555555555555";

const remoteTab = (tabId: string, agentActiveAt: string | null = null) => ({
  tabId,
  url: "https://example.com/",
  title: "Example",
  faviconUrl: null,
  loading: false,
  canGoBack: false,
  canGoForward: false,
  agentActiveAt,
  userControlUntil: null,
});

function resetStores() {
  globalThis.localStorage.clear();
  useTabsStore.setState({ tabs: [], activeTabId: null, activationSeq: 0, layout: null, focusedPaneId: null });
  useBrowserStore.setState({ tabs: {}, projectTabs: {}, sessions: {}, pending: {}, gone: {}, closeConfirm: null });
}

const activeTab = () => {
  const state = useTabsStore.getState();
  return state.tabs.find((tab) => tab.id === state.activeTabId) ?? null;
};

describe("opening the project's browser", () => {
  beforeEach(resetStores);

  test("a browser tab already open in this window comes first", () => {
    const { openTab } = useTabsStore.getState();
    openTab({ kind: "browser", path: browserTabPath(P, T) });
    openTab({ kind: "browser", path: browserTabPath(OTHER, T2) });
    openTab({ kind: "chat", path: CHAT });
    useBrowserStore.setState({ projectTabs: { [P]: [T2] } });
    openProjectBrowser(P);
    expect(activeTab()?.path).toBe(browserTabPath(P, T));
    expect(useTabsStore.getState().tabs).toHaveLength(3);
  });

  test("else the newest remote tab that is still open", () => {
    useTabsStore.getState().openTab({ kind: "chat", path: CHAT });
    useBrowserStore.setState({
      projectTabs: { [P]: [T, T2] },
      tabs: { [T]: remoteTab(T) },
      gone: { [T2]: true },
    });
    openProjectBrowser(P);
    expect(activeTab()).toMatchObject({ kind: "browser", path: browserTabPath(P, T), title: "Example" });
  });

  test("else a new tab, created by its page once the browser is ready", () => {
    useTabsStore.getState().openTab({ kind: "chat", path: CHAT });
    openProjectBrowser(P);
    const opened = parseBrowserTabPath(activeTab()?.path ?? "");
    expect(opened?.projectId).toBe(P);
    expect(useBrowserStore.getState().pending[opened?.tabId ?? ""]).toEqual({ projectId: P, url: NEW_TAB_URL });
  });

  test("an address opens beside the focused pane when asked", () => {
    useTabsStore.getState().openTab({ kind: "chat", path: CHAT });
    openBrowserUrl(P, "https://example.com/", { split: true });
    const state = useTabsStore.getState();
    expect(state.tabs).toHaveLength(2);
    expect(activeTab()?.title).toBe("example.com");
  });
});

describe("closing a browser tab", () => {
  let uninstall: () => void = () => undefined;
  let api: FetchStub;
  let deleteStatus = 200;
  const warn = console.warn;

  beforeAll(() => {
    uninstall = installBrowserCloseGuard();
  });
  afterAll(() => uninstall());

  beforeEach(() => {
    resetStores();
    deleteStatus = 200;
    api = stubFetch(() =>
      deleteStatus === 200
        ? {}
        : { status: deleteStatus, body: deleteStatus === 404 ? { code: "browser_tab_not_found" } : { message: "no" } },
    );
    useTabsStore.getState().openTab({ kind: "chat", path: CHAT });
  });

  afterEach(() => {
    api.restore();
    console.warn = warn;
  });

  const openLocal = (tabId: string) => {
    useTabsStore.getState().openTab({ kind: "browser", path: browserTabPath(P, tabId) });
    return useTabsStore.getState().activeTabId as string;
  };

  test("closes the remote tab too", async () => {
    useBrowserStore.setState({ tabs: { [T]: remoteTab(T) }, projectTabs: { [P]: [T] } });
    useTabsStore.getState().closeTab(openLocal(T));
    await settle();
    expect(api.calls.map((call) => `${call.method} ${call.path}`)).toEqual([`DELETE /projects/${P}/browser/tabs/${T}`]);
    expect(useBrowserStore.getState().gone[T]).toBe(true);
    expect(useBrowserStore.getState().projectTabs[P]).toEqual([]);
  });

  test("a tab the agent used in the last minute asks first, and stays open", async () => {
    const recent = new Date(Date.now() - BROWSER_AGENT_ACTIVE_WINDOW_MS / 2).toISOString();
    useBrowserStore.setState({ tabs: { [T]: { ...remoteTab(T, recent), url: "https://github.com/x" } } });
    const local = openLocal(T);
    useTabsStore.getState().closeTab(local);
    await settle();
    expect(useBrowserStore.getState().closeConfirm).toEqual({
      localTabId: local,
      projectId: P,
      tabId: T,
      host: "github.com",
    });
    expect(useTabsStore.getState().tabs.some((tab) => tab.id === local)).toBe(true);
    expect(api.calls).toEqual([]);
  });

  test("after the agent's minute it closes without asking", async () => {
    const old = new Date(Date.now() - BROWSER_AGENT_ACTIVE_WINDOW_MS - 1_000).toISOString();
    useBrowserStore.setState({ tabs: { [T]: remoteTab(T, old) } });
    useTabsStore.getState().closeTab(openLocal(T));
    await settle();
    expect(useBrowserStore.getState().closeConfirm).toBeNull();
    expect(api.calls).toHaveLength(1);
  });

  test("a placeholder still being created only drops its request", async () => {
    useBrowserStore.getState().setPending(T, { projectId: P, url: NEW_TAB_URL });
    useTabsStore.getState().closeTab(openLocal(T));
    await settle();
    expect(useBrowserStore.getState().pending[T]).toBeUndefined();
    expect(api.calls).toEqual([]);
  });

  test("a tab the computer already closed is not closed again", async () => {
    useBrowserStore.setState({ gone: { [T]: true } });
    useTabsStore.getState().closeTab(openLocal(T));
    await settle();
    expect(api.calls).toEqual([]);
  });

  test("a remote tab already gone counts as closed, quietly", async () => {
    deleteStatus = 404;
    const warnings: unknown[] = [];
    console.warn = (...args: unknown[]) => warnings.push(args);
    useTabsStore.getState().closeTab(openLocal(T2));
    await settle();
    expect(api.calls).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  test("any other failure is said out loud", async () => {
    deleteStatus = 500;
    const warnings: unknown[] = [];
    console.warn = (...args: unknown[]) => warnings.push(args);
    const toasts: unknown[] = [];
    const showError = toast.error;
    toast.error = ((message: unknown) => toasts.push(message)) as typeof toast.error;
    try {
      useTabsStore.getState().closeTab(openLocal(T2));
      await settle();
    } finally {
      toast.error = showError;
    }
    expect(warnings).toHaveLength(1);
    expect(toasts).toEqual(["Couldn't close that tab on the project's computer. It may stay open there."]);
  });

  test("closing another kind of tab leaves the browser alone", async () => {
    openLocal(T);
    const chat = useTabsStore.getState().tabs.find((tab) => tab.kind === "chat");
    useTabsStore.getState().closeTab(chat?.id ?? "");
    await settle();
    expect(useTabsStore.getState().tabs.map((tab) => tab.kind)).toEqual(["browser"]);
    expect(api.calls).toEqual([]);
  });
});

describe("an address that names no tab", () => {
  beforeEach(resetStores);

  test("the project still reads from it when its id is whole", () => {
    expect(projectOfBrowserPath(`/projects/${P}/browser/new`)).toBe(P);
    expect(projectOfBrowserPath(`/projects/${P.toUpperCase()}/browser`)).toBe(P);
    expect(projectOfBrowserPath(`/projects/not-a-uuid/browser/${T}`)).toBeNull();
    expect(projectOfBrowserPath(`/projects/${P}/files`)).toBeNull();
  });

  test("Open a new tab opens one in that project's browser", () => {
    const went: string[] = [];
    useTabsStore.getState().openTab({ kind: "chat", path: CHAT });
    openInsteadOfBrokenBrowserPath(`/projects/${P}/browser/oops`, (to) => went.push(to));
    const opened = parseBrowserTabPath(activeTab()?.path ?? "");
    expect(opened?.projectId).toBe(P);
    expect(useBrowserStore.getState().pending[opened?.tabId ?? ""]).toEqual({ projectId: P, url: NEW_TAB_URL });
    expect(went).toEqual([]);
  });

  test("with no project to go to, it goes home", () => {
    const went: string[] = [];
    openInsteadOfBrokenBrowserPath("/projects/nope/browser/oops", (to) => went.push(to));
    expect(went).toEqual(["/"]);
    expect(useTabsStore.getState().tabs).toEqual([]);
  });
});
