import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { TaskConversationItem } from "../../../api/task-conversation";
import { CHAT_ROW_CHECKPOINT_DATA_ATTRIBUTE } from "../../../lib/chat-message-checkpoints";
import { useChatSessionStore } from "../../../stores/chat-session-store";
import type { TaskConversationTaskState } from "../../../stores/task-conversation-store";
import { makeStorage } from "../../../test-utils/storage-polyfill";
import { TooltipProvider } from "../../ui";
import type { ConversationRowScroller } from "../use-conversation-virtualizer";

(globalThis as unknown as { localStorage: Storage }).localStorage = makeStorage();
mock.module("@/assets/provider-logos/claude-code.svg", () => ({ default: "claude-code.svg" }));
mock.module("@/assets/provider-logos/codex.svg", () => ({ default: "codex.svg" }));
mock.module("@/assets/provider-logos/opencode.svg", () => ({ default: "opencode.svg" }));
mock.module("@/components/ui/cn", () => ({
  cn: (...values: Array<string | null | false | undefined>) => values.filter(Boolean).join(" "),
}));
mock.module("sonner", () => ({ toast: { success: mock(() => undefined), error: mock(() => undefined) } }));

const { TaskConversationTimeline } = await import("../TaskConversationTimeline");

let mountedRoot: Root | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  useChatSessionStore.getState().reset();
});

describe("TaskConversationTimeline windowing", () => {
  it("announces each reply that settles at the tail while the reader follows it, and nothing else", () => {
    const { root, scroller } = installDom();
    const done = (id: string) => ({ ...reply(0), id, text: "Done." }) as TaskConversationItem;
    const page = Array.from({ length: 50 }, (_, index) => reply(index + 100));
    const render = (items: TaskConversationItem[], followsTail = true) =>
      act(() =>
        mountedRoot?.render(timelineNode(taskState(items), { scrollerRef: { current: scroller }, followsTail })),
      );
    const region = () => root.querySelector('[data-testid="chat-tail-announcer"]');
    mountedRoot = createRoot(root);
    render(page);
    expect(region()?.textContent).toBe("");

    // An earlier page above is not news.
    const earlier = Array.from({ length: 50 }, (_, index) => reply(index));
    render([...earlier, ...page]);
    expect(region()?.textContent).toBe("");

    render([...earlier, ...page, done("d1")]);
    expect(region()?.textContent).toBe("Done.");
    const first = region()?.firstElementChild;

    // The same words again, after a prompt, are a new announcement: a new node in the region.
    render([...earlier, ...page, done("d1"), prompt("p2"), done("d2")]);
    expect(region()?.textContent).toBe("Done.");
    expect(region()?.firstElementChild).not.toBe(first);

    // A reader scrolled up into the history hears nothing new.
    const node = region()?.firstElementChild;
    render([...earlier, ...page, done("d1"), prompt("p2"), done("d2"), reply(999)], false);
    expect(region()?.firstElementChild).toBe(node);
  });

  it("lets a focused row go once focus leaves the list", () => {
    const { root, scroller, window } = installDom();
    const items = Array.from({ length: 500 }, (_, index) => reply(index));
    mountedRoot = createRoot(root);
    act(() => mountedRoot?.render(timelineNode(taskState(items), { scrollerRef: { current: scroller } })));
    scrollTo(scroller, 0);
    const row = root.querySelector<HTMLElement>('[data-index="1"]');
    act(() => row?.dispatchEvent(new window.Event("focusin", { bubbles: true })));
    scrollTo(scroller, scroller.scrollHeight);
    expect(mountedIds(root)).toContain("reply-1");

    act(() => row?.dispatchEvent(new window.Event("focusout", { bubbles: true })));
    expect(mountedIds(root)).not.toContain("reply-1");
  });

  it("mounts only the rows near the view of a 2,000-row history, newest rows included", () => {
    const { root, scroller } = installDom();
    const items = Array.from({ length: 2_000 }, (_, index) => reply(index));
    mountedRoot = createRoot(root);
    act(() => mountedRoot?.render(timelineNode(taskState(items), { scrollerRef: { current: scroller } })));

    const mounted = mountedIds(root);
    expect(mounted.length).toBeGreaterThan(3);
    expect(mounted.length).toBeLessThan(40);
    expect(mounted.slice(-3)).toEqual(["reply-1997", "reply-1998", "reply-1999"]);
    expect(mounted).not.toContain("reply-0");
    // The list still spans the whole history, so the scrollbar reflects every row.
    const list = root.querySelector<HTMLElement>('[data-testid="task-conversation-timeline"] > div.relative');
    expect(Number.parseInt(list?.style.height ?? "0", 10)).toBeGreaterThan(2_000 * 50);
  });

  it("mounts the oldest rows when the reader scrolls to the start, keeping the newest rows", () => {
    const { root, scroller } = installDom();
    const items = Array.from({ length: 500 }, (_, index) => reply(index));
    mountedRoot = createRoot(root);
    act(() => mountedRoot?.render(timelineNode(taskState(items), { scrollerRef: { current: scroller } })));

    scrollTo(scroller, 0);

    const mounted = mountedIds(root);
    expect(mounted.slice(0, 2)).toEqual(["reply-0", "reply-1"]);
    expect(mounted.slice(-3)).toEqual(["reply-497", "reply-498", "reply-499"]);
    expect(mounted).not.toContain("reply-250");
  });

  it("keeps the reader on the same rows when an earlier page arrives above them", () => {
    const { root, scroller } = installDom();
    const page = Array.from({ length: 300 }, (_, index) => reply(index + 100));
    mountedRoot = createRoot(root);
    act(() => mountedRoot?.render(timelineNode(taskState(page), { scrollerRef: { current: scroller } })));
    scrollTo(scroller, 5_000);
    const before = scroller.scrollTop;
    const mountedBefore = mountedIds(root);

    const earlier = Array.from({ length: 100 }, (_, index) => reply(index));
    act(() =>
      mountedRoot?.render(timelineNode(taskState([...earlier, ...page]), { scrollerRef: { current: scroller } })),
    );

    // The scroll moved down by the new page's height, so the same rows are still on screen.
    expect(scroller.scrollTop).toBeGreaterThan(before + 100 * 50);
    expect(mountedIds(root)).toEqual(expect.arrayContaining(mountedBefore.slice(0, -3)));
    expect(mountedIds(root)).not.toContain("reply-0");
  });

  it("names the prompt a windowed row belongs to, however far back that prompt is", () => {
    const { root, scroller } = installDom();
    const items = [prompt("prompt-a"), ...Array.from({ length: 300 }, (_, index) => reply(index))];
    mountedRoot = createRoot(root);
    act(() => mountedRoot?.render(timelineNode(taskState(items), { scrollerRef: { current: scroller } })));

    const row = root.querySelector<HTMLElement>('[data-index="300"]');
    expect(root.querySelector('[data-index="0"]')).toBeNull();
    expect(row?.getAttribute(CHAT_ROW_CHECKPOINT_DATA_ATTRIBUTE)).toBe("prompt-a");
  });

  it("scrolls a checkpoint jump to a row that is not mounted", () => {
    const { root, scroller } = installDom();
    const rowScrollerRef = createRef<ConversationRowScroller>();
    mountedRoot = createRoot(root);
    act(() =>
      mountedRoot?.render(
        timelineNode(taskState(Array.from({ length: 500 }, (_, index) => reply(index))), {
          scrollerRef: { current: scroller },
          rowScrollerRef,
        }),
      ),
    );
    const before = scroller.scrollTop;

    let found = false;
    act(() => {
      found = rowScrollerRef.current?.scrollToItem("reply-10") ?? false;
    });

    expect(found).toBe(true);
    expect(scroller.scrollTop).toBeLessThan(before);
    expect(rowScrollerRef.current?.scrollToItem("missing")).toBe(false);
  });

  it("brings a Needs-you deep-linked question that is not mounted into the window", () => {
    const globals = globalThis as unknown as { location?: unknown };
    const originalLocation = globals.location;
    globals.location = { search: "?question=question-10-id" };
    try {
      const { root, scroller } = installDom();
      const items = Array.from({ length: 500 }, (_, index) => (index === 10 ? question("question-10") : reply(index)));
      mountedRoot = createRoot(root);
      act(() => mountedRoot?.render(timelineNode(taskState(items), { scrollerRef: { current: scroller } })));

      expect(root.querySelector('[data-question-id="question-10-id"]')).not.toBeNull();
    } finally {
      globals.location = originalLocation;
    }
  });

  it("keeps the focused row mounted after it scrolls out of the window", () => {
    const { root, scroller, window } = installDom();
    const items = Array.from({ length: 500 }, (_, index) => reply(index));
    mountedRoot = createRoot(root);
    act(() => mountedRoot?.render(timelineNode(taskState(items), { scrollerRef: { current: scroller } })));
    scrollTo(scroller, 0);

    const button = root.querySelector<HTMLElement>('[data-conversation-item-id="reply-2"] button');
    if (!button) throw new Error("reply-2 has no button");
    act(() => {
      button.dispatchEvent(new window.Event("focusin", { bubbles: true }));
    });
    scrollTo(scroller, 1_000_000);

    const mounted = mountedIds(root);
    expect(mounted).toContain("reply-2");
    expect(mounted).not.toContain("reply-3");
  });

  it("reopens a tool group the reader opened after it scrolls back into the window", async () => {
    const originalFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = mock((url: string) => {
      urls.push(url);
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ messages: [], next_from_seq: null }),
      } as Response);
    }) as unknown as typeof fetch;
    try {
      const { root, scroller } = installDom();
      const items = [toolGroup(), ...Array.from({ length: 300 }, (_, index) => reply(index))];
      mountedRoot = createRoot(root);
      act(() => mountedRoot?.render(timelineNode(taskState(items), { scrollerRef: { current: scroller } })));
      scrollTo(scroller, 0);
      act(() => root.querySelector<HTMLButtonElement>('[data-testid="tool-group-row"] button')?.click());
      await settle();

      scrollTo(scroller, 1_000_000);
      expect(root.querySelector('[data-testid="tool-group-row"]')).toBeNull();
      scrollTo(scroller, 0);
      await settle();

      const trigger = root.querySelector('[data-testid="tool-group-row"] button');
      expect(trigger?.getAttribute("aria-expanded")).toBe("true");
      expect(urls).toHaveLength(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

function mountedIds(root: HTMLElement): string[] {
  return Array.from(root.querySelectorAll("[data-conversation-item-id]"), (element) =>
    element.getAttribute("data-conversation-item-id"),
  ).filter((id): id is string => id !== null);
}

function scrollTo(scroller: HTMLElement, top: number): void {
  act(() => {
    scroller.scrollTop = top;
    scroller.dispatchEvent(new (scroller.ownerDocument.defaultView as Window).Event("scroll"));
  });
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function timelineNode(
  state: TaskConversationTaskState,
  extraProps: Record<string, unknown>,
): ReturnType<typeof createElement> {
  return createElement(
    MemoryRouter,
    null,
    createElement(
      TooltipProvider,
      null,
      createElement(TaskConversationTimeline, {
        state,
        currentUser: null,
        fallbackModel: "gpt-5.5",
        activeSessionStatus: "idle",
        canEditTask: true,
        taskId: `task-${Math.random()}`,
        onLoadEarlier: async () => {},
        onRetry: () => {},
        onResetMessage: async () => {},
        scrollerRef: { current: null },
        followsTail: true,
        ...extraProps,
      }),
    ),
  );
}

/** A DOM with one scroller that reports a 600px view; scrolls clamp to the content like a browser's. */
function installDom(): { root: HTMLElement; scroller: HTMLElement; window: Window & typeof globalThis } {
  const { window } = parseHTML(
    '<!doctype html><html><body><section id="scroller"><div id="root"></div></section></body></html>',
  );
  const globals = globalThis as unknown as Record<string, unknown>;
  Object.assign(globals, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLFormElement: window.HTMLFormElement,
    Element: window.Element,
    Node: window.Node,
    DOMParser: window.DOMParser,
    getComputedStyle: () => ({ animationName: "none" }),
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
    scrollHeight: { get: () => Math.max(600, contentHeight()) },
    scrollTop: {
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.max(0, Math.min(value, Math.max(0, contentHeight() - 600)));
      },
    },
    scrollTo: {
      value: ({ top = 0 }: { top?: number }) => {
        scroller.scrollTop = top;
        scroller.dispatchEvent(new window.Event("scroll"));
      },
    },
  });
  return { root, scroller, window: window as unknown as Window & typeof globalThis };
}

function taskState(items: readonly TaskConversationItem[]): TaskConversationTaskState {
  return {
    principalKey: "user-1:team-1",
    accessGeneration: 1,
    items,
    nextCursor: null,
    hasMore: false,
    loadState: "ready",
    error: null,
    pageLoading: false,
    pageError: null,
    accessDenied: false,
    stateGeneration: 1,
    latestRequestGeneration: 1,
    pageRequestGeneration: 1,
    recoveryRequestGeneration: 0,
    adoptionGeneration: 1,
    activeSessionId: "session-codex",
    activeEpochIndex: 2,
    scrollTop: 0,
    followsTail: true,
  };
}

function reply(index: number): TaskConversationItem {
  return {
    id: `reply-${index}`,
    epochIndex: 2,
    seq: index + 10,
    createdAt: "2026-07-27T12:00:00.000Z",
    type: "message",
    sourceSessionId: "session-codex",
    role: "assistant",
    text: `Reply number ${index}`,
    model: null,
  };
}

function prompt(id: string): TaskConversationItem {
  return { ...reply(0), id, role: "user", text: "Prompt" } as TaskConversationItem;
}

function question(id: string): TaskConversationItem {
  return {
    id,
    epochIndex: 2,
    seq: 20,
    createdAt: "2026-07-27T12:00:00.000Z",
    type: "question",
    sourceSessionId: "session-codex",
    questionId: `${id}-id`,
    header: "Choice",
    question: "Pick one",
    options: [{ id: "one", label: "One", description: "First", preview: null }],
    multiSelect: false,
    allowFreeText: false,
    status: "pending",
    selectedOptionIds: [],
    freeText: null,
  };
}

function toolGroup(): TaskConversationItem {
  return {
    id: "tool_group:session-codex:4",
    epochIndex: 2,
    seq: 4,
    createdAt: "2026-07-27T12:00:00.000Z",
    type: "tool_group",
    sessionId: "session-codex",
    fromSeq: 4,
    toSeq: 5,
    toolNames: ["Read"],
    callCount: 1,
    thinkingCount: 0,
    subagentCount: 0,
    previews: [],
    contentTruncated: true,
  };
}
