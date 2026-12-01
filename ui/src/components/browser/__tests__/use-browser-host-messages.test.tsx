import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, createRef } from "react";
import { browserTabPath } from "../../../lib/browser-contract";
import { useTabsStore } from "../../../stores/tabs-store";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import type { BrowserViewportHandle } from "../BrowserViewport";
import { useBrowserStore } from "../browser-store";
import { useBrowserHostMessages } from "../use-browser-host-messages";
import { type MountedDom, mountDom, wireTab } from "./browser-test-kit";

installStoragePolyfills();

const P = "11111111-1111-4111-8111-111111111111";
const T = "22222222-2222-4222-8222-222222222222";
const POPUP = "33333333-3333-4333-8333-333333333333";

let host: ReturnType<typeof useBrowserHostMessages> | null = null;
const shown: unknown[] = [];
const viewportRef = createRef<BrowserViewportHandle>() as { current: BrowserViewportHandle | null };

function Harness() {
  host = useBrowserHostMessages({ projectId: P, tabId: T, viewportRef });
  return null;
}

describe("messages from the computer's browser", () => {
  let dom: MountedDom;

  beforeEach(async () => {
    globalThis.localStorage.clear();
    useTabsStore.setState({ tabs: [], activeTabId: null, activationSeq: 0, layout: null, focusedPaneId: null });
    useBrowserStore.setState({ tabs: {}, projectTabs: { [P]: [T] }, gone: {} });
    shown.length = 0;
    viewportRef.current = {
      focus: () => undefined,
      blur: () => undefined,
      showDialog: (dialog) => shown.push(dialog),
      showFileChooser: (multiple) => shown.push({ fileChooser: multiple }),
    };
    dom = mountDom();
    await dom.render(<Harness />);
  });

  afterEach(async () => {
    await dom.unmount();
  });

  test("a tab the page opened comes to the front; this tab's own update does not", async () => {
    await act(async () => host?.onMessage({ type: "tab", tab: wireTab(T) }));
    expect(useTabsStore.getState().tabs).toEqual([]);
    await act(async () => host?.onMessage({ type: "tab", tab: wireTab(POPUP, "https://example.org/", "Popup") }));
    expect(useTabsStore.getState().tabs.map((tab) => tab.path)).toEqual([browserTabPath(P, POPUP)]);
    expect(useBrowserStore.getState().projectTabs[P]).toEqual([T, POPUP]);
  });

  test("a crash shows until the page navigates again", async () => {
    await act(async () => host?.onMessage({ type: "crashed" }));
    expect(host?.crashed).toBe(true);
    await act(async () =>
      host?.onMessage({ type: "navigated", tab_id: T, url: "https://example.com/next", title: "Next" }),
    );
    expect(host?.crashed).toBe(false);
  });

  test("page dialogs and file pickers go to the viewport; closed marks the tab gone", async () => {
    await act(async () => host?.onMessage({ type: "dialog", kind: "prompt", message: "Name?", default_prompt: "Ada" }));
    await act(async () => host?.onMessage({ type: "file_chooser", multiple: true }));
    expect(shown).toEqual([{ kind: "prompt", message: "Name?", defaultPrompt: "Ada" }, { fileChooser: true }]);
    await act(async () => host?.onMessage({ type: "degraded", value: true }));
    expect(host?.degraded).toBe(true);
    await act(async () => host?.onMessage({ type: "closed" }));
    expect(useBrowserStore.getState().gone[T]).toBe(true);
  });

  test("a blocked address shows until the tab is somewhere else", async () => {
    await act(async () => host?.onMessage({ type: "blocked", host: "demo.sites.example.com" }));
    expect(host?.blocked).toBe("demo.sites.example.com");
    // The browser's own error page for it, or the same host again, keeps the panel.
    await act(async () =>
      host?.onMessage({ type: "navigated", tab_id: T, url: "chrome-error://chromewebdata/", title: "" }),
    );
    await act(async () =>
      host?.onMessage({ type: "navigated", tab_id: T, url: "https://demo.sites.example.com/", title: "" }),
    );
    // Another tab's navigation is not this tab's.
    await act(async () =>
      host?.onMessage({ type: "navigated", tab_id: POPUP, url: "https://example.org/", title: "" }),
    );
    expect(host?.blocked).toBe("demo.sites.example.com");
    await act(async () =>
      host?.onMessage({ type: "navigated", tab_id: T, url: "https://example.com/", title: "Example" }),
    );
    expect(host?.blocked).toBeNull();
  });
});
