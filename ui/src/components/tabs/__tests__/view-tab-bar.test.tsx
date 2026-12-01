import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { useTabsStore } from "../../../stores/tabs-store";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import { TooltipProvider } from "../../ui/tooltip";
import { ViewTabBar } from "../ViewTabBar";

installStoragePolyfills();
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

const PREVIEW = "/tasks/a?view=preview&layout=full&file=index.html";
const FILES = "/tasks/a?view=files&layout=full";

async function render(activeTabId: string): Promise<Document> {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root?.render(
      <MemoryRouter>
        <TooltipProvider>
          <ViewTabBar ownerId="chat-a" paneId="pane-view" activeTabId={activeTabId} />
        </TooltipProvider>
      </MemoryRouter>,
    );
    await Promise.resolve();
  });
  return document as unknown as Document;
}

describe("ViewTabBar", () => {
  beforeEach(() => {
    useTabsStore.setState({
      tabs: [
        { id: "chat-a", kind: "chat", path: "/tasks/a", title: "Chat A" },
        { id: "chat-b", kind: "chat", path: "/tasks/b", title: "Chat B" },
        { id: "preview-a", kind: "preview", path: PREVIEW, title: "index.html · Chat A" },
        { id: "files-a", kind: "file", path: FILES, title: "Files · Chat A" },
        { id: "preview-b", kind: "preview", path: "/tasks/b?view=preview&layout=full", title: "Preview · Chat B" },
      ],
      activeTabId: "chat-a",
      layout: {
        type: "split",
        id: "s",
        direction: "row",
        ratio: 0.5,
        a: { type: "pane", id: "pane-chat", tabId: "chat-a" },
        b: { type: "pane", id: "pane-view", tabId: "preview-a" },
      },
      focusedPaneId: "pane-chat",
      parkedLayouts: [],
    });
  });
  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
  });

  test("lists the chat's own views by name, with the shown one selected, and none of another chat's", async () => {
    const document = await render("preview-a");
    const tabs = [...document.querySelectorAll("[role='tab']")];
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Preview", "Files"]);
    expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["true", "false"]);
  });

  test("pressing an inner tab shows that view in the pane", async () => {
    const document = await render("preview-a");
    const files = [...document.querySelectorAll("[role='tab']")][1] as HTMLElement;
    // Radix picks a tab on the press, as a browser's tab does.
    await act(async () => {
      const press = new (globalThis as unknown as { window: { Event: typeof Event } }).window.Event("mousedown", {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperties(press, { button: { value: 0 }, ctrlKey: { value: false } });
      files.dispatchEvent(press);
    });
    const pane = useTabsStore.getState().layout;
    expect(JSON.stringify(pane)).toContain("files-a");
    expect(JSON.stringify(pane)).not.toContain("preview-a");
    expect(useTabsStore.getState().activeTabId).toBe("files-a");
  });

  test("closing an inner tab keeps the split on the chat's other view", async () => {
    const document = await render("preview-a");
    const close = document.querySelector("[aria-label='Close Preview']") as HTMLElement;
    await act(async () => {
      close.click();
      await Promise.resolve();
    });
    expect(useTabsStore.getState().tabs.some((tab) => tab.id === "preview-a")).toBe(false);
    expect(JSON.stringify(useTabsStore.getState().layout)).toContain("files-a");
  });

  test("offers an Open a view button", async () => {
    const document = await render("preview-a");
    expect(document.querySelector("[aria-label='Open a view']")).not.toBeNull();
  });
});
