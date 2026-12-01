import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { panesOf } from "../../../stores/tabs-layout";
import { type TabDescriptor, useTabsStore } from "../../../stores/tabs-store";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import { PaneHandle } from "../PaneHandle";

installStoragePolyfills();
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

const tabs: TabDescriptor[] = [
  { id: "a", kind: "file", path: "/a", title: "Alpha" },
  { id: "b", kind: "file", path: "/b", title: "Beta" },
];

async function render(paneId: string, tab: TabDescriptor): Promise<Document> {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root?.render(
      <MemoryRouter>
        <PaneHandle paneId={paneId} tab={tab} />
      </MemoryRouter>,
    );
    await Promise.resolve();
  });
  return document as unknown as Document;
}

describe("PaneHandle", () => {
  beforeEach(() => {
    useTabsStore.setState({ tabs, activeTabId: null, layout: null, focusedPaneId: null });
    useTabsStore.getState().activateTab("a");
    const main = useTabsStore.getState().focusedPaneId ?? "";
    useTabsStore.getState().dropTab("b", main, "right");
  });
  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
  });

  test("names its move grip and its close control after the pane's tab", async () => {
    const pane = panesOf(useTabsStore.getState().layout).find((item) => item.tabId === "b");
    const document = await render(pane?.id ?? "", tabs[1] as TabDescriptor);
    expect(document.querySelector("[aria-label='Move or close Beta']")?.textContent).toContain("Beta");
    expect(document.querySelector("[aria-label='Close pane Beta']")).not.toBeNull();
  });

  test("its close control closes the pane and keeps the tab in the strip", async () => {
    const pane = panesOf(useTabsStore.getState().layout).find((item) => item.tabId === "b");
    const document = await render(pane?.id ?? "", tabs[1] as TabDescriptor);
    const close = document.querySelector("[aria-label='Close pane Beta']") as unknown as HTMLElement;
    await act(async () => close.click());
    expect(panesOf(useTabsStore.getState().layout).map((item) => item.tabId)).toEqual(["a"]);
    expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(["a", "b"]);
  });
});
