import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { useTabDragStore } from "../../../stores/tab-drag-store";
import { useTabsStore } from "../../../stores/tabs-store";
import { useTaskStore } from "../../../stores/task-store";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import { TooltipProvider } from "../../ui/tooltip";

installStoragePolyfills();
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let isMobile = false;
mock.module("../../../hooks/use-breakpoint", () => ({ useBreakpoint: () => ({ isMobile }) }));
// Keep the launcher's other exports: a module mock outlives this file in the same test process.
const realLauncher = await import("../TabLauncher");
mock.module("../TabLauncher", () => ({ ...realLauncher, TabLauncher: () => <button type="button">Add tab</button> }));

const { TabStrip, pointerLiftsTab, dropPositionFor } = await import("../TabStrip");
const { paneAt } = await import("../../../stores/tabs-layout");
const { tabTooltipRows } = await import("../tab-meta");

let root: Root | null = null;

async function render(): Promise<Document> {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root?.render(
      <MemoryRouter>
        <TooltipProvider>
          <TabStrip />
        </TooltipProvider>
      </MemoryRouter>,
    );
    await Promise.resolve();
  });
  return document as unknown as Document;
}

describe("TabStrip", () => {
  beforeEach(() => {
    isMobile = false;
    useTabsStore.setState({ tabs: [], activeTabId: null, layout: null, focusedPaneId: null });
    useTaskStore.setState({ tasks: [] });
  });
  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
  });

  test("renders the permanent first tab without a close control", async () => {
    useTabsStore.setState({ tabs: [{ id: "a", kind: "file", path: "/a" }], activeTabId: "a" });
    const document = await render();
    expect(document.querySelector("[data-testid='tab-strip']")).not.toBeNull();
    expect(document.querySelectorAll("[role='tab']").length).toBe(1);
    expect(document.querySelector("[aria-label^='Close']")).toBeNull();
    expect(document.querySelector("[role='tab']")?.textContent).toContain("a");
    expect(document.body.textContent).toContain("Add tab");
  });

  test("keyboard cycling under a project filter skips the tabs of other projects", async () => {
    useTabsStore.setState({
      tabs: [
        { id: "a1", kind: "file", path: "/projects/pa", title: "A1" },
        { id: "b1", kind: "file", path: "/projects/pb", title: "B1" },
        { id: "a2", kind: "file", path: "/projects/pa/files", title: "A2" },
      ],
      activeTabId: "a1",
      projectFilter: "pa",
    });
    const document = await render();
    expect([...document.querySelectorAll("[role='tab']")].map((tab) => tab.textContent)).toEqual(["A1", "A2"]);
    const press = (code: string) =>
      act(async () => {
        const event = new window.Event("keydown", { bubbles: true, cancelable: true });
        Object.assign(event, { code, metaKey: true, shiftKey: true });
        window.dispatchEvent(event);
      });
    await press("BracketRight");
    expect(useTabsStore.getState().activeTabId).toBe("a2");
    await press("BracketRight");
    expect(useTabsStore.getState().activeTabId).toBe("a1");
    await press("BracketLeft");
    expect(useTabsStore.getState().activeTabId).toBe("a2");
    useTabsStore.setState({ projectFilter: null });
    await act(async () => {});
    await press("BracketRight");
    expect(useTabsStore.getState().activeTabId).toBe("a1");
    await press("BracketRight");
    expect(useTabsStore.getState().activeTabId).toBe("b1");
  });

  test("shows where a pane carried up from the window lands as a tab", async () => {
    useTabsStore.setState({
      tabs: [
        { id: "a", kind: "file", path: "/a", title: "A" },
        { id: "b", kind: "file", path: "/b", title: "B" },
      ],
      activeTabId: "a",
    });
    const document = await render();
    const strip = document.querySelector("[data-testid='tab-strip']");
    expect(strip?.hasAttribute("data-tab-strip")).toBe(true);

    await act(async () => useTabDragStore.getState().begin("b", "pane-b"));
    expect(strip?.hasAttribute("data-pane-drop")).toBe(false);
    expect(document.querySelector("[data-testid='tab-strip-drop-caret']")).toBeNull();

    await act(async () => useTabDragStore.getState().setStripSlot(1));
    expect(strip?.hasAttribute("data-pane-drop")).toBe(true);
    expect(document.querySelector("[data-testid='tab-strip-drop-caret']")).not.toBeNull();

    await act(async () => useTabDragStore.getState().end());
    expect(strip?.hasAttribute("data-pane-drop")).toBe(false);
    expect(document.querySelector("[data-testid='tab-strip-drop-caret']")).toBeNull();
  });

  const splitTabs = (activeTabId: string, focusedPaneId: string) => ({
    tabs: [
      { id: "chat-a", kind: "chat" as const, path: "/tasks/a", title: "Chat A" },
      { id: "chat-b", kind: "chat" as const, path: "/tasks/b", title: "Chat B" },
      {
        id: "view-a",
        kind: "preview" as const,
        path: "/tasks/a?view=preview&layout=full&file=index.html",
        title: "index.html · Chat A",
      },
      { id: "files-a", kind: "file" as const, path: "/tasks/a?view=files&layout=full", title: "Files · Chat A" },
    ],
    activeTabId,
    layout: {
      type: "split" as const,
      id: "s",
      direction: "row" as const,
      ratio: 0.5,
      a: { type: "pane" as const, id: "p1", tabId: "chat-a" },
      b: { type: "pane" as const, id: "p2", tabId: "view-a" },
    },
    focusedPaneId,
  });

  test("a chat and its Preview are one chip of two halves: the chat, and the view its split shows", async () => {
    useTabsStore.setState(splitTabs("view-a", "p2"));
    const document = await render();
    const chips = [...document.querySelectorAll("[data-testid='tab-strip'] [role='tab']")];
    // Chat A and its Preview, Chat B: the chat's other open view (Files) has no half of its own.
    expect(chips.map((chip) => chip.textContent?.trim())).toEqual(["Chat A", "Preview", "Chat B"]);
    const split = document.querySelectorAll("[data-testid='split-tab']");
    expect(split).toHaveLength(1);
    expect(split[0]?.getAttribute("data-tab-id")).toBe("chat-a");
    // The view has the window's focus, so its half is the selected one, not the chat's.
    const selected = chips.filter((chip) => chip.getAttribute("aria-selected") === "true");
    expect(selected.map((chip) => chip.textContent?.trim())).toEqual(["Preview"]);
    expect(split[0]?.querySelector("[data-half-focused]")?.textContent).toContain("Preview");
  });

  test("the focus on the chat selects the chat's half, and the view's half stays quietly shown", async () => {
    useTabsStore.setState(splitTabs("chat-a", "p1"));
    const document = await render();
    const chips = [...document.querySelectorAll("[data-testid='split-tab'] [role='tab']")];
    expect(chips.find((chip) => chip.getAttribute("aria-selected") === "true")?.textContent).toContain("Chat A");
    expect(document.querySelector("[data-half-focused]")?.textContent).toContain("Chat A");
  });

  test("the half shows the view the split is on: another inner tab renames it", async () => {
    useTabsStore.setState({
      ...splitTabs("files-a", "p2"),
      layout: {
        type: "split",
        id: "s",
        direction: "row",
        ratio: 0.5,
        a: { type: "pane", id: "p1", tabId: "chat-a" },
        b: { type: "pane", id: "p2", tabId: "files-a" },
      },
    });
    const document = await render();
    const chips = [...document.querySelectorAll("[data-testid='split-tab'] [role='tab']")];
    expect(chips.map((chip) => chip.textContent?.trim())).toEqual(["Chat A", "Files"]);
  });

  test("a split chip has one close control, and it closes the chat with all its views", async () => {
    useTabsStore.setState(splitTabs("chat-a", "p1"));
    const document = await render();
    const closes = [...document.querySelectorAll("[data-testid='split-tab'] [aria-label^='Close']")];
    // One, after both halves: not one per half.
    expect(closes.map((close) => close.getAttribute("aria-label"))).toEqual(["Close Chat A and its views"]);
    expect(closes[0]?.closest("[role='tab']")).toBeNull();
    // Always in sight, like a single tab's.
    expect(closes[0]?.className).not.toContain("opacity-0");
    expect(closes[0]?.className).not.toContain("w-0");
    await act(async () => {
      (closes[0] as HTMLElement).dispatchEvent(
        new (globalThis as unknown as { window: { Event: typeof Event } }).window.Event("click", { bubbles: true }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const ids = useTabsStore.getState().tabs.map((tab) => tab.id);
    expect(ids).toEqual(["chat-b"]);
  });

  test("a chat with no view beside it keeps a single chip", async () => {
    useTabsStore.setState(splitTabs("chat-b", "p1"));
    useTabsStore.setState({ layout: { type: "pane", id: "p1", tabId: "chat-b" } });
    const document = await render();
    expect(document.querySelector("[data-testid='split-tab']")).toBeNull();
  });

  test("a view whose chat is not open keeps a chip of its own", async () => {
    useTabsStore.setState({
      tabs: [
        { id: "chat-b", kind: "chat", path: "/tasks/b", title: "Chat B" },
        { id: "view-a", kind: "preview", path: "/tasks/a?view=preview&layout=full", title: "Preview · Chat A" },
      ],
      activeTabId: "chat-b",
    });
    const document = await render();
    expect(document.querySelectorAll("[role='tab']")).toHaveLength(2);
  });

  test("every tab shows its close control, lighter on a tab that is not the focused one", async () => {
    useTabsStore.setState({
      tabs: [
        { id: "a", kind: "file", path: "/a", title: "A" },
        { id: "b", kind: "file", path: "/b", title: "B" },
      ],
      activeTabId: "a",
    });
    const document = await render();
    const closes = [...document.querySelectorAll("[aria-label^='Close']")];
    expect(closes).toHaveLength(2);
    // In sight at rest: no hover, no width trick, no opacity of zero.
    for (const close of closes) {
      expect(close.className).not.toContain("opacity-0");
      expect(close.className).not.toContain("w-0");
    }
    expect(closes[0]?.className).toContain("text-foreground/70");
    expect(closes[1]?.className).toContain("text-foreground/40");
  });

  test("tabs are one size and shrink together: the list is as wide as its tabs at full size", async () => {
    useTabsStore.setState({
      ...splitTabs("chat-a", "p1"),
      tabs: splitTabs("chat-a", "p1").tabs.slice(0, 3),
    });
    const document = await render();
    const list = document.querySelector("[aria-label='Open tabs']") as HTMLElement | null;
    // Chat A is a split chip (22rem), Chat B a single tab (13.75rem).
    expect(list?.getAttribute("style")).toContain("width:35.75rem");
    const tabs = [...document.querySelectorAll("[data-tab-slot]")];
    expect(tabs).toHaveLength(2);
    expect((tabs[0] as HTMLElement).style.flexBasis).toBe("22rem");
    expect((tabs[1] as HTMLElement).style.flexBasis).toBe("13.75rem");
  });

  test("a hairline stands at a tab's edge, and the focused tab has none beside it", async () => {
    useTabsStore.setState({
      tabs: [
        { id: "a", kind: "file", path: "/a", title: "A" },
        { id: "b", kind: "file", path: "/b", title: "B" },
      ],
      activeTabId: "a",
    });
    const document = await render();
    const [first, second] = [...document.querySelectorAll("[data-tab-slot]")];
    // The hairline is the tab's own: gone beside the focused tab, the hovered one, and after the last.
    for (const tab of [first, second]) {
      expect(tab?.className).toContain("before:w-px");
      expect(tab?.className).toContain("data-[active]:before:opacity-0");
      expect(tab?.className).toContain("[&:has(+[data-active])]:before:opacity-0");
      expect(tab?.className).toContain("last:before:hidden");
    }
    expect(first?.hasAttribute("data-active")).toBe(true);
    expect(second?.hasAttribute("data-active")).toBe(false);
  });

  test("keeps the strip hidden on mobile", async () => {
    isMobile = true;
    useTabsStore.setState({ tabs: [{ id: "a", kind: "file", path: "/a" }], activeTabId: "a" });
    const document = await render();
    expect(document.querySelector("[data-testid='tab-strip']")).toBeNull();
  });

  /** A mouse-shaped event linkedom can carry: it models no MouseEvent constructor. */
  function mouseEvent(type: string): Event {
    const { window } = globalThis as unknown as { window: { Event: typeof Event } };
    const event = new window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, {
      button: { value: 0 },
      buttons: { value: 1 },
      pointerId: { value: 1 },
      pointerType: { value: "mouse" },
      clientX: { value: 0 },
      clientY: { value: 0 },
      isPrimary: { value: true },
    });
    return event;
  }

  /**
   * Drives a close the way a browser does, including the two behaviors linkedom
   * does not implement and that this fix exists for:
   *
   * - pointer capture: once an element captures the pointer, the click is
   *   delivered to the capturing element, not to what was under the cursor
   * - Radix activates a tab on mousedown, before any click
   *
   * Without them the test would pass against the unfixed component, so they are
   * modelled here rather than assumed away.
   */
  async function closeByGesture(document: Document, label: string): Promise<void> {
    const close = document.querySelector(`[aria-label='${label}']`);
    const trigger = close?.closest("[role='tab']");
    if (!close || !trigger) throw new Error(`missing ${label}`);

    let captured: Element | null = null;
    Object.defineProperty(trigger, "setPointerCapture", {
      value: () => {
        captured = trigger;
      },
      configurable: true,
    });
    Object.defineProperty(trigger, "hasPointerCapture", { value: () => captured === trigger, configurable: true });
    Object.defineProperty(trigger, "releasePointerCapture", {
      value: () => {
        captured = null;
      },
      configurable: true,
    });

    await act(async () => {
      close.dispatchEvent(mouseEvent("pointerdown"));
      // Radix selects the tab on mousedown unless the control stops it, and the
      // strip's own route sync then re-derives that tab — which is how closing
      // used to drop the neighbor instead.
      const mousedown = mouseEvent("mousedown");
      close.dispatchEvent(mousedown);
      const activatedByMousedown = !mousedown.defaultPrevented;
      if (activatedByMousedown) useTabsStore.getState().activateTab(tabIdOf(trigger, document));
      // A captured pointer hands the click to the capturing element instead.
      (captured ?? close).dispatchEvent(mouseEvent("click"));
      // Radix re-asserts the selection it made on mousedown after the click.
      if (activatedByMousedown) useTabsStore.getState().activateTab(tabIdOf(trigger, document));
      await Promise.resolve();
    });
  }

  /** The store id behind a rendered trigger, by its position in the strip. */
  function tabIdOf(trigger: Element, document: Document): string {
    const triggers = Array.from(document.querySelectorAll("[role='tab']"));
    return useTabsStore.getState().tabs[triggers.indexOf(trigger)]?.id ?? "";
  }

  test("closing the active tab removes it and hands over to the neighbor", async () => {
    useTabsStore.setState({
      tabs: [
        { id: "a", kind: "file", path: "/a" },
        { id: "b", kind: "preview", path: "/b" },
      ],
      activeTabId: "a",
    });
    const document = await render();

    await closeByGesture(document, "Close a");

    expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(["b"]);
    expect(useTabsStore.getState().activeTabId).toBe("b");
  });

  test("closing an inactive tab leaves the active one alone", async () => {
    useTabsStore.setState({
      tabs: [
        { id: "a", kind: "file", path: "/a" },
        { id: "b", kind: "preview", path: "/b" },
      ],
      activeTabId: "b",
    });
    const document = await render();

    await closeByGesture(document, "Close a");

    expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(["b"]);
    // The close gesture must not activate the tab it is removing: doing so is
    // what made the strip re-derive that tab from the route and drop the
    // neighbor instead.
    expect(useTabsStore.getState().activeTabId).toBe("b");
  });

  test("a chat tab reads like its Recents row: logo leads, the state marker comes before the close control", async () => {
    const chat = (id: string, over: Record<string, unknown>) =>
      ({
        id,
        title: id,
        brief: "",
        provider: "claude",
        createdAt: "2026-10-01T10:00:00.000Z",
        status: "review",
        participants: [],
        ...over,
      }) as never;
    useTaskStore.setState({ tasks: [chat("t1", { sessionStatus: "running" }), chat("t2", { status: "completed" })] });
    useTabsStore.setState({
      tabs: [
        { id: "a", kind: "file", path: "/a" },
        { id: "b", kind: "chat", path: "/tasks/t1" },
        { id: "c", kind: "chat", path: "/tasks/t2" },
      ],
      activeTabId: "a",
    });
    const document = await render();
    const [, running, unread] = Array.from(document.querySelectorAll("[role='tab']"));

    // The running chat keeps Claude's logo up front; the spinner sits in the trailing slot.
    expect(running?.querySelector("[aria-label='Claude is working']")).not.toBeNull();
    const spinner = running?.querySelector(".animate-spin");
    const close = running?.querySelector("[aria-label='Close t1']");
    expect(spinner).not.toBeNull();
    // The close control is always in sight, so the marker has a place of its own just before it.
    expect(close).not.toBeNull();
    const order = Array.from(running?.querySelectorAll("*") ?? []);
    expect(order.indexOf(spinner as Element)).toBeGreaterThanOrEqual(0);
    expect(order.indexOf(spinner as Element)).toBeLessThan(order.indexOf(close as Element));

    // An idle chat out of sight shows the unread dot, and no done badge.
    expect(unread?.querySelector("[aria-label='Unread']")).not.toBeNull();
    expect(unread?.querySelector("[aria-label='Done']")).toBeNull();
    expect(unread?.hasAttribute("data-unread")).toBe(true);
  });

  test("makes each tab button itself the tooltip trigger so the description reaches keyboard and screen-reader users", async () => {
    useTabsStore.setState({
      tabs: [
        { id: "a", kind: "chat", path: "/tasks/a", title: "A" },
        { id: "b", kind: "chat", path: "/tasks/b", title: "B" },
      ],
      activeTabId: "a",
    });
    const document = await render();
    const tabs = Array.from(document.querySelectorAll("[role='tab']"));
    expect(tabs.length).toBe(2);
    for (const tab of tabs) expect(tab.getAttribute("data-slot")).toBe("tooltip-trigger");
  });

  test("renders two triggers and a non-nested close control", async () => {
    useTabsStore.setState({
      tabs: [
        { id: "a", kind: "file", path: "/a" },
        { id: "b", kind: "preview", path: "/b" },
      ],
      activeTabId: "a",
    });
    const document = await render();
    expect(document.querySelectorAll("[role='tab']").length).toBe(2);
    const closeControl = document.querySelector("[aria-label='Close a']");
    expect(closeControl).not.toBeNull();
    expect(closeControl?.getAttribute("tabindex")).toBe("0");
    expect(document.querySelector("button button")).toBeNull();
  });
});

describe("pointerLiftsTab", () => {
  const stripBottom = 56;

  test("keeps a tab on the strip until the pointer is clearly below it", () => {
    expect(pointerLiftsTab(60, stripBottom, false)).toBe(false);
    expect(pointerLiftsTab(56 + 15, stripBottom, false)).toBe(true);
  });

  test("keeps a lifted tab lifted until the pointer is back over the strip", () => {
    expect(pointerLiftsTab(58, stripBottom, true)).toBe(true);
    expect(pointerLiftsTab(50, stripBottom, true)).toBe(false);
  });
});

describe("paneAt", () => {
  const panes = [
    { id: "left", rect: { x: 0, y: 60, width: 500, height: 700 } },
    { id: "right", rect: { x: 500, y: 60, width: 500, height: 700 } },
  ];

  test("finds the pane under the pointer", () => {
    expect(paneAt({ x: 100, y: 300 }, panes)?.id).toBe("left");
    expect(paneAt({ x: 900, y: 300 }, panes)?.id).toBe("right");
  });

  test("answers null outside every pane", () => {
    expect(paneAt({ x: 100, y: 20 }, panes)).toBeNull();
  });
});

describe("dropPositionFor", () => {
  // Four places the carried tab could take, centres 60 apart.
  const places = [50, 110, 170, 230];

  test("is the place whose centre the carried tab's centre is nearest", () => {
    expect(dropPositionFor(40, places, 0)).toBe(0);
    expect(dropPositionFor(120, places, 0)).toBe(1);
    expect(dropPositionFor(180, places, 0)).toBe(2);
    expect(dropPositionFor(400, places, 0)).toBe(3);
    expect(dropPositionFor(-20, places, 3)).toBe(0);
  });

  test("holds the current place until another is clearly nearer", () => {
    // Between place 1 (110) and place 2 (170) at 141: place 2 leads by 2px, inside the margin.
    expect(dropPositionFor(141, places, 1)).toBe(1);
    // At 150 place 2 leads by 20px.
    expect(dropPositionFor(150, places, 1)).toBe(2);
    // And back again: from place 2 it takes a clear lead to return.
    expect(dropPositionFor(139, places, 2)).toBe(2);
    expect(dropPositionFor(125, places, 2)).toBe(1);
  });

  test("has one place in a strip of one", () => {
    expect(dropPositionFor(300, [50], 0)).toBe(0);
  });
});

describe("tabTooltipRows", () => {
  const tasks = [
    { id: "t1", title: "Landing page", brief: "brief one", projectId: "p1" },
    { id: "t2", title: " ", brief: "Only a brief", projectId: null },
  ];
  const projects = [{ id: "p1", name: "Bean & Bloom" }];
  const tab = (kind: "chat" | "file" | "preview" | "link", path: string) => ({ id: "x", kind, path, title: "Files" });

  test("names the chat and its project for a chat tab", () => {
    expect(tabTooltipRows(tab("chat", "/tasks/t1"), tasks, projects)).toEqual([
      { label: "Chat", value: "Landing page" },
      { label: "Project", value: "Bean & Bloom" },
    ]);
  });

  test("names the owning chat for a file or preview tab whose route carries a query", () => {
    expect(tabTooltipRows(tab("file", "/tasks/t1?view=files"), tasks, projects)).toEqual([
      { label: "Chat", value: "Landing page" },
      { label: "Project", value: "Bean & Bloom" },
    ]);
    expect(tabTooltipRows(tab("preview", "/agent-v2/t1?file=index.html"), tasks, projects)[0]).toEqual({
      label: "Chat",
      value: "Landing page",
    });
  });

  test("falls back to the brief when the chat has no title, and omits a missing project", () => {
    expect(tabTooltipRows(tab("chat", "/tasks/t2"), tasks, projects)).toEqual([
      { label: "Chat", value: "Only a brief" },
    ]);
  });

  test("shows only the project on a project route", () => {
    expect(tabTooltipRows(tab("file", "/projects/p1/files"), tasks, projects)).toEqual([
      { label: "Project", value: "Bean & Bloom" },
    ]);
  });

  test("shows nothing for link tabs, unknown chats and unrelated routes", () => {
    expect(tabTooltipRows(tab("link", "/tasks/t1"), tasks, projects)).toEqual([]);
    expect(tabTooltipRows(tab("chat", "/tasks/unknown"), tasks, projects)).toEqual([]);
    expect(tabTooltipRows(tab("preview", "/recents"), tasks, projects)).toEqual([]);
  });
});
