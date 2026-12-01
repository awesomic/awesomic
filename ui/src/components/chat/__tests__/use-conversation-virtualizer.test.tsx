import { afterEach, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { TaskConversationItem } from "../../../api/task-conversation";

// The library picks layout effects only when a document exists as it loads, as in a browser.
(globalThis as unknown as { document: Document }).document = parseHTML("<!doctype html><html></html>").document;
const { useConversationVirtualizer } = await import("../use-conversation-virtualizer");

let mountedRoot: Root | null = null;

afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
});

it("follows the scroll after a remount with remembered row sizes whose scroller ref an ancestor attaches", () => {
  const { root, scroller, window } = installDom();
  const rows = Array.from({ length: 500 }, (_, index) => row(index));
  mountedRoot = createRoot(root);
  act(() => mountedRoot?.render(createElement(Ancestor, { rows, scroller })));
  act(() => mountedRoot?.unmount());

  // Remount: the remembered sizes leave nothing to measure, so no size change renders again.
  mountedRoot = createRoot(root);
  act(() => mountedRoot?.render(createElement(Ancestor, { rows, scroller })));
  act(() => {
    scroller.scrollTop = 0;
    scroller.dispatchEvent(new window.Event("scroll"));
  });

  expect(mountedIndexes(root).slice(0, 2)).toEqual(["0", "1"]);
});

/** Owns the scroller ref; React attaches it after the child's layout effects have run. */
function Ancestor({ rows, scroller }: { rows: TaskConversationItem[]; scroller: HTMLElement }) {
  const scrollerRef = useRef<HTMLElement | null>(null);
  return createElement(
    "div",
    { ref: (node: HTMLElement | null) => (scrollerRef.current = node ? scroller : null) },
    createElement(List, { rows, scrollerRef }),
  );
}

function List({ rows, scrollerRef }: { rows: TaskConversationItem[]; scrollerRef: { current: HTMLElement | null } }) {
  const listRef = useRef<HTMLDivElement>(null);
  const { virtualizer } = useConversationVirtualizer({
    taskId: "task-remount",
    rows,
    dayLabels: rows.map(() => null),
    scrollerRef,
    listRef,
    rowScrollerRef: undefined,
    followsTail: true,
  });
  return createElement(
    "div",
    { ref: listRef, className: "relative", style: { height: virtualizer.getTotalSize() } },
    virtualizer
      .getVirtualItems()
      .map((item) =>
        createElement("div", { key: item.key, ref: virtualizer.measureElement, "data-index": item.index }),
      ),
  );
}

function mountedIndexes(root: HTMLElement): string[] {
  return Array.from(root.querySelectorAll("[data-index]"), (element) => element.getAttribute("data-index") ?? "");
}

function installDom(): { root: HTMLElement; scroller: HTMLElement; window: Window & typeof globalThis } {
  const { window } = parseHTML(
    '<!doctype html><html><body><section id="scroller"><div id="root"></div></section></body></html>',
  );
  Object.assign(globalThis as unknown as Record<string, unknown>, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(callback, 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const scroller = window.document.getElementById("scroller") as unknown as HTMLElement;
  const root = window.document.getElementById("root") as unknown as HTMLElement;
  let scrollTop = 0;
  const contentHeight = () =>
    Number.parseInt(root.querySelector<HTMLElement>("div.relative")?.style.height ?? "0", 10) || 0;
  // Every row is 100px tall; the list starts at the top of the scrolled content.
  Object.defineProperties(window.HTMLElement.prototype, {
    offsetHeight: { configurable: true, get: () => 100 },
    getBoundingClientRect: {
      configurable: true,
      value(this: HTMLElement) {
        const top = this === scroller ? 0 : -scrollTop;
        return { top, bottom: top + 100, left: 0, right: 800, width: 800, height: 100 };
      },
    },
  });
  Object.defineProperties(scroller, {
    clientHeight: { get: () => 600 },
    offsetHeight: { get: () => 600 },
    offsetWidth: { get: () => 800 },
    scrollTop: {
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.max(0, Math.min(value, Math.max(0, contentHeight() - 600)));
      },
    },
  });
  return { root, scroller, window: window as unknown as Window & typeof globalThis };
}

function row(index: number): TaskConversationItem {
  return {
    id: `row-${index}`,
    epochIndex: 1,
    seq: index,
    createdAt: "2026-07-27T12:00:00.000Z",
    type: "message",
    sourceSessionId: "session-1",
    role: "assistant",
    text: `Row ${index}`,
    model: null,
  };
}
