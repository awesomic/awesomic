import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { browserTabPath } from "../../../lib/browser-contract";
import { useTabsStore } from "../../../stores/tabs-store";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import { usePhoneTabClose } from "../BrowserPhoneControls";
import { useBrowserStore } from "../browser-store";
import { installBrowserCloseGuard } from "../browser-tabs";
import { type FetchStub, type MountedDom, mountDom, settle, stubFetch } from "./browser-test-kit";

installStoragePolyfills();

const P = "11111111-1111-4111-8111-111111111111";
const T = "22222222-2222-4222-8222-222222222222";

let closing: ReturnType<typeof usePhoneTabClose> | null = null;

function Harness() {
  closing = usePhoneTabClose(P);
  return null;
}

function meta(agentActiveAt: string | null) {
  return {
    tabId: T,
    url: "https://example.com/",
    title: "Example",
    faviconUrl: null,
    loading: false,
    canGoBack: false,
    canGoForward: false,
    agentActiveAt,
    userControlUntil: null,
  };
}

describe("closing a tab from the phone's tab list", () => {
  let dom: MountedDom;
  let api: FetchStub;
  let uninstall: () => void;

  beforeEach(async () => {
    globalThis.localStorage.clear();
    useTabsStore.setState({ tabs: [], activeTabId: null, activationSeq: 0, layout: null, focusedPaneId: null });
    useTabsStore.getState().openTab({ kind: "browser", path: browserTabPath(P, T), title: "Example" });
    useBrowserStore.setState({ tabs: {}, projectTabs: { [P]: [T] }, gone: {}, pending: {}, closeConfirm: null });
    api = stubFetch(() => ({}));
    uninstall = installBrowserCloseGuard();
    dom = mountDom();
    await dom.render(<Harness />);
  });

  afterEach(async () => {
    await dom.unmount();
    uninstall();
    api.restore();
  });

  test("a tab the agent is using asks first, and closes nothing until confirmed", async () => {
    useBrowserStore.setState({ tabs: { [T]: meta(new Date().toISOString()) } });
    await act(async () => closing?.request(T));
    expect(closing?.confirming).toEqual({ tabId: T, host: "example.com" });
    expect(api.calls).toEqual([]);

    await act(async () => closing?.answer(false));
    expect(closing?.confirming).toBeNull();
    expect(useTabsStore.getState().tabs.map((tab) => tab.path)).toEqual([browserTabPath(P, T)]);
    expect(api.calls).toEqual([]);

    await act(async () => closing?.request(T));
    await act(async () => closing?.answer(true));
    await settle();
    expect(api.calls.map((call) => `${call.method} ${call.path}`)).toEqual([`DELETE /projects/${P}/browser/tabs/${T}`]);
  });

  test("closing the window's only tab opens a new tab instead of a 'not open' panel", async () => {
    useBrowserStore.setState({ tabs: { [T]: meta(null) } });
    await act(async () => closing?.request(T));
    await settle();
    const tabs = useTabsStore.getState().tabs;
    expect(tabs).toHaveLength(1);
    expect(tabs[0]?.path).not.toBe(browserTabPath(P, T));
    expect(tabs[0]?.title).toBe("New tab");
    expect(Object.values(useBrowserStore.getState().pending)).toEqual([{ projectId: P, url: "about:blank" }]);
    expect(api.calls.map((call) => `${call.method} ${call.path}`)).toEqual([`DELETE /projects/${P}/browser/tabs/${T}`]);
  });
});
