import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { Activity, act, createElement, createRef, type RefObject, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { TaskConversationItem } from "../../../api/task-conversation";
import { useChatSessionStore } from "../../../stores/chat-session-store";
import type { TaskConversationTaskState } from "../../../stores/task-conversation-store";
import { makeStorage } from "../../../test-utils/storage-polyfill";
import { TooltipProvider } from "../../ui";
import {
  CHAT_SEARCH_ACTIVE_HIGHLIGHT,
  CHAT_SEARCH_MATCH_HIGHLIGHT,
  clearChatSearchHighlights,
  paintChatSearchHighlights,
} from "../chat-search-highlight";
import type { ChatSearchController } from "../use-chat-search";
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
const { useChatSearch } = await import("../use-chat-search");

let mountedRoot: Root | null = null;
const highlights = new Map<string, { ranges: Range[] }>();

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  highlights.clear();
  useChatSessionStore.getState().reset();
});

describe("useChatSearch", () => {
  // Value: protects the issue's job — a phrase far up a long chat, in a row the
  // window has not drawn, is found, jumped to, drawn and highlighted.
  it("jumps to a match whose row is not mounted, mounts it and highlights the occurrence", async () => {
    const { root, scroller, content } = installDom();
    const items = Array.from({ length: 500 }, (_, index) =>
      index === 10 ? reply(10, "We moved the pricing table to the footer.") : reply(index),
    );
    const pauseFollowing = mock(() => undefined);
    const search = renderHarness(root, scroller, content, items, pauseFollowing);
    scrollTo(scroller, scroller.scrollHeight);
    expect(mountedIds(root)).not.toContain("reply-10");

    act(() => search.current?.openSearch());
    act(() => search.current?.setQuery("Pricing   TABLE"));
    for (let frame = 0; frame < 10 && !highlights.get(CHAT_SEARCH_ACTIVE_HIGHLIGHT)?.ranges.length; frame += 1) {
      await settle();
    }

    expect(search.current?.total).toBe(1);
    expect(search.current?.activeIndex).toBe(0);
    expect(pauseFollowing).toHaveBeenCalled();
    expect(mountedIds(root)).toContain("reply-10");
    const active = highlights.get(CHAT_SEARCH_ACTIVE_HIGHLIGHT)?.ranges ?? [];
    expect(active.map((range) => range.toString())).toEqual(["pricing table"]);
    expect(highlights.get(CHAT_SEARCH_MATCH_HIGHLIGHT)?.ranges).toHaveLength(1);

    // Closing clears the marks.
    act(() => search.current?.close());
    expect(highlights.has(CHAT_SEARCH_ACTIVE_HIGHLIGHT)).toBe(false);
  });

  // Value: protects the step order and the occurrence-to-mark mapping — Enter
  // walks up the chat from its newest occurrence (the last one in the newest
  // row), and the solid mark is on the counted occurrence, not the row's first.
  it("steps up the chat from the newest occurrence, marking each one in turn, and wraps", async () => {
    const { root, scroller, content } = installDom();
    const items = Array.from({ length: 300 }, (_, index) =>
      index === 5 || index === 290 ? reply(index, "launch notes, then the launch date") : reply(index),
    );
    const search = renderHarness(root, scroller, content, items, () => undefined);
    scrollTo(scroller, scroller.scrollHeight);
    act(() => search.current?.openSearch());
    act(() => search.current?.setQuery("launch"));
    await settleFrames();
    expect(search.current?.total).toBe(4);
    expect(activeMark()).toEqual({ row: "reply-290", after: " date" });

    act(() => search.current?.step(1));
    await settleFrames();
    expect(activeMark()).toEqual({ row: "reply-290", after: " notes, then the launch date" });

    act(() => search.current?.step(1));
    await settleFrames();
    expect(search.current?.activeIndex).toBe(2);
    expect(activeMark()).toEqual({ row: "reply-5", after: " date" });

    act(() => search.current?.step(-1));
    act(() => search.current?.step(-1));
    act(() => search.current?.step(-1));
    await settleFrames();
    expect(search.current?.activeIndex).toBe(3);
    expect(activeMark()).toEqual({ row: "reply-5", after: " notes, then the launch date" });
  });

  // Value: protects "a counted match is the one that gets marked" in a prompt —
  // a skill chip drawn inside the text is neither counted nor marked, so it can
  // never take the solid mark from the word the count points at.
  it("leaves a skill chip inside a prompt out of the count and the marks", async () => {
    const { root, scroller, content } = installDom();
    const withChip = {
      ...reply(1, "Refresh the logo on the pricing page"),
      id: "prompt-1",
      role: "user",
      skills: [{ id: "skill-1", name: "Logo design", slug: "logo-design", insertAt: 0 }],
    } as TaskConversationItem;
    const search = renderHarness(root, scroller, content, [reply(0), withChip], () => undefined);
    act(() => search.current?.openSearch());
    act(() => search.current?.setQuery("logo"));
    await settleFrames();
    expect(root.textContent).toContain("Logo design");
    expect(search.current?.total).toBe(1);
    expect(highlights.get(CHAT_SEARCH_MATCH_HIGHLIGHT)?.ranges).toHaveLength(1);
    expect(activeMark()).toEqual({ row: "prompt-1", after: " on the pricing page" });
  });

  // Value: protects the reader's place when a hidden tab comes back — React's
  // Activity re-runs effects on reveal, and the search must not jump back to "1 of n".
  it("keeps the active match when the chat's tab is hidden and shown again", async () => {
    const { root, scroller, content } = installDom();
    const items = Array.from({ length: 40 }, (_, index) => reply(index, `Round ${index}: launch checklist`));
    const search = renderHarness(root, scroller, content, items, () => undefined);
    act(() => search.current?.openSearch());
    act(() => search.current?.setQuery("launch"));
    await settleFrames();
    act(() => search.current?.step(1));
    act(() => search.current?.step(1));
    await settleFrames();
    expect(search.current?.activeIndex).toBe(2);

    act(() => renderTree("hidden"));
    act(() => renderTree("visible"));
    await settleFrames();
    expect(search.current?.activeIndex).toBe(2);
    expect(activeMark()?.row).toBe("reply-37");
  });

  // Value: protects a search typed before its answer is loaded — when an earlier
  // page (or a settling reply) brings the first match, the reader is taken to it,
  // not left on "1 of 1" with nothing selected.
  it("jumps to the first match that arrives after the query", async () => {
    const { root, scroller, content } = installDom();
    const rows = Array.from({ length: 300 }, (_, index) => reply(index));
    const search = renderHarness(root, scroller, content, rows, () => undefined);
    scrollTo(scroller, scroller.scrollHeight);
    act(() => search.current?.openSearch());
    act(() => search.current?.setQuery("testimonials"));
    await settleFrames();
    expect(search.current?.total).toBe(0);

    // The row arrives far up the chat, outside the window.
    expect(mountedIds(root)).not.toContain("reply-5");
    harness.items = rows.map((row, index) => (index === 5 ? reply(5, "Moved the testimonials up.") : row));
    act(() => renderTree("visible"));
    await settleFrames();
    expect(search.current?.total).toBe(1);
    expect(mountedIds(root)).toContain("reply-5");
    expect(activeMark()?.row).toBe("reply-5");
  });

  // Value: protects the marks after the transcript remounts (a view switch, a
  // panel rebuilt) — they follow the transcript now on the page, not the one
  // that was removed.
  it("marks the transcript that is mounted now after the old one is replaced", async () => {
    const { root, scroller, content, window } = installDom();
    const items = [reply(1, "launch checklist")];
    const search = renderHarness(root, scroller, content, items, () => undefined);
    act(() => search.current?.openSearch());
    act(() => search.current?.setQuery("launch"));
    await settleFrames();
    expect(activeMark()?.row).toBe("reply-1");

    const remounted = window.document.createElement("div");
    remounted.innerHTML =
      '<div data-conversation-item-id="reply-1"><p data-chat-search-body="">launch checklist</p></div>';
    window.document.body.appendChild(remounted);
    content.remove();
    harness.content.current = remounted as unknown as HTMLElement;
    act(() => renderTree("visible"));
    await settleFrames();
    // A change in the transcript now on the page is marked: a second occurrence appears in it.
    const body = remounted.querySelector("[data-chat-search-body]");
    act(() => {
      body?.appendChild(window.document.createTextNode(" and the launch date"));
    });
    await settleFrames();
    const marks = highlights.get(CHAT_SEARCH_MATCH_HIGHLIGHT)?.ranges ?? [];
    expect(marks).toHaveLength(2);
    for (const mark of marks) {
      const node = (mark as unknown as FakeRangeLike).endContainer;
      expect(remounted.contains(node as unknown as Node)).toBe(true);
    }
  });

  // Value: protects "count == marks" when the drawn text differs from what the
  // store holds (a roster name in a mention, a renamed project, a table): once a
  // row is drawn, it is counted from what the page shows.
  it("counts a drawn row from its drawn text", async () => {
    const { root, scroller, content, window } = installDom();
    const search = renderHarness(root, scroller, content, [reply(1)], () => undefined);
    const drawnOnly = { ...reply(5, "Ask [@Ann](/u/0e7c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b)") } as TaskConversationItem;
    harness.searchItems = [drawnOnly, reply(1)];
    const live = window.document.createElement("div");
    live.innerHTML =
      '<div data-conversation-item-id="reply-5"><p data-chat-search-body="">Ask <span data-slot="avatar">BL</span>@Bob Lee</p></div>';
    content.appendChild(live);
    act(() => renderTree("visible"));
    act(() => search.current?.openSearch());
    act(() => search.current?.setQuery("Bob Lee"));
    await settleFrames();
    expect(search.current?.total).toBe(1);
    expect(activeMark()).toEqual({ row: "reply-5", after: "" });
  });

  // Value: protects "count == marks" for a row found only by its drawn text that
  // mounts while the search already has matches — once re-counted, it is marked
  // too, without waiting for another change on the page.
  it("marks a row the re-count adds, while other matches already show", async () => {
    const { root, scroller, content, window } = installDom();
    const search = renderHarness(root, scroller, content, [reply(2)], () => undefined);
    // A transcript React does not re-render here: the row mounting is the only change on it.
    const transcript = window.document.createElement("div");
    transcript.innerHTML =
      '<div data-conversation-item-id="reply-1"><p data-chat-search-body="">Bob Lee joined</p></div>';
    window.document.body.appendChild(transcript);
    harness.content.current = transcript as unknown as HTMLElement;
    const drawnOnly = { ...reply(0, "Ask [@Ann](/u/0e7c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b)") } as TaskConversationItem;
    harness.searchItems = [drawnOnly, reply(1, "Bob Lee joined")];
    act(() => renderTree("visible"));
    act(() => search.current?.openSearch());
    act(() => search.current?.setQuery("Bob Lee"));
    await settleFrames();
    expect(search.current?.total).toBe(1);

    const live = window.document.createElement("div");
    live.innerHTML = '<div data-conversation-item-id="reply-0"><p data-chat-search-body="">Ask @Bob Lee</p></div>';
    act(() => {
      transcript.appendChild(live);
    });
    await settleFrames();
    expect(search.current?.total).toBe(2);
    expect(highlights.get(CHAT_SEARCH_MATCH_HIGHLIGHT)?.ranges).toHaveLength(2);
  });

  // Value: protects the reader's place when the row they were taken to turns out,
  // once drawn, to hold no match (a stored "@Ann" drawn as the roster's "Bob") —
  // the selection moves to the next match still listed (here the only other one) and the reader is taken there, not left
  // on an unmarked row while the count points elsewhere.
  it("takes the reader to the match now in its place when the active row's drawn text holds none", async () => {
    const { root, scroller, content, window } = installDom();
    const rows = Array.from({ length: 300 }, (_, index) => (index === 5 ? reply(5, "Ann reviewed it") : reply(index)));
    const search = renderHarness(root, scroller, content, rows, () => undefined);
    scrollTo(scroller, scroller.scrollHeight);
    const renamed = { ...reply(900, "Ask [@Ann](/u/0e7c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b)") } as TaskConversationItem;
    harness.searchItems = [...rows, renamed];
    const live = window.document.createElement("div");
    live.innerHTML = '<div data-conversation-item-id="reply-900"><p data-chat-search-body="">Ask @Bob Lee</p></div>';
    content.appendChild(live);
    act(() => renderTree("visible"));
    expect(mountedIds(root)).not.toContain("reply-5");

    act(() => search.current?.openSearch());
    act(() => search.current?.setQuery("Ann"));
    await settleFrames();
    expect(search.current?.total).toBe(1);
    expect(mountedIds(root)).toContain("reply-5");
    expect(activeMark()?.row).toBe("reply-5");
  });

  // Value: protects the reader's place mid-list — when the match they stepped to
  // disappears (its row, once drawn, holds none), they are taken to the next
  // older match, not thrown back to the newest one.
  it("takes the reader to the neighbouring match when the active one disappears", async () => {
    const { root, scroller, content } = installDom();
    const rows = Array.from({ length: 300 }, (_, index) =>
      index === 5 || index === 150 || index === 280 ? reply(index, `Ann note ${index}`) : reply(index),
    );
    const search = renderHarness(root, scroller, content, rows, () => undefined);
    scrollTo(scroller, scroller.scrollHeight);
    act(() => search.current?.openSearch());
    act(() => search.current?.setQuery("Ann"));
    await settleFrames();
    act(() => search.current?.step(1));
    await settleFrames();
    expect(activeMark()?.row).toBe("reply-150");

    // The row the reader is on loses its match.
    harness.searchItems = rows.map((row, index) => (index === 150 ? reply(150, "Bob note") : row));
    act(() => renderTree("visible"));
    await settleFrames();
    expect(search.current?.total).toBe(2);
    expect(search.current?.activeIndex).toBe(1);
    expect(activeMark()?.row).toBe("reply-5");
  });

  // Value: protects "a new query starts at 1 of n" — refining the query after
  // stepping takes the reader to the new query's newest match, wherever they were.
  it("lands a refined query on its newest match when the row the reader was on holds none", async () => {
    const { root, scroller, content } = installDom();
    const rows = Array.from({ length: 300 }, (_, index) => {
      if (index === 100) return reply(100, "Ann only here");
      return index === 5 || index === 150 || index === 280 ? reply(index, `Ann note ${index}`) : reply(index);
    });
    const search = renderHarness(root, scroller, content, rows, () => undefined);
    scrollTo(scroller, scroller.scrollHeight);
    act(() => search.current?.openSearch());
    act(() => search.current?.setQuery("Ann"));
    await settleFrames();
    act(() => search.current?.step(1));
    await settleFrames();
    act(() => search.current?.step(1));
    await settleFrames();
    expect(activeMark()?.row).toBe("reply-100");

    act(() => search.current?.setQuery("Ann note"));
    await settleFrames();
    expect(search.current?.total).toBe(3);
    expect(search.current?.activeIndex).toBe(0);
    expect(activeMark()?.row).toBe("reply-280");
  });

  // Value: protects "a new query starts at 1 of n" when the first read of the
  // drawn rows reshuffles the top — the newest projected row is drawn without a
  // match while a newer one is drawn with one: the reader lands on that newest.
  it("lands a new query on the newest match after the first read of the drawn rows", async () => {
    const { root, scroller, content, window } = installDom();
    const rows = Array.from({ length: 300 }, (_, index) => (index === 5 ? reply(5, "Ann reviewed it") : reply(index)));
    const search = renderHarness(root, scroller, content, rows, () => undefined);
    scrollTo(scroller, scroller.scrollHeight);
    const renamed = { ...reply(900, "Ask [@Ann](/u/0e7c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b)") } as TaskConversationItem;
    const gained = { ...reply(950, "Ask [@Carl](/u/1e7c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b)") } as TaskConversationItem;
    harness.searchItems = [...rows, renamed, gained];
    const live = window.document.createElement("div");
    live.innerHTML =
      '<div data-conversation-item-id="reply-900"><p data-chat-search-body="">Ask @Bob Lee</p></div>' +
      '<div data-conversation-item-id="reply-950"><p data-chat-search-body="">Ask @Ann Lee</p></div>';
    content.appendChild(live);
    act(() => renderTree("visible"));

    act(() => search.current?.openSearch());
    act(() => search.current?.setQuery("Ann"));
    await settleFrames();
    expect(search.current?.total).toBe(2);
    expect(search.current?.activeIndex).toBe(0);
    expect(activeMark()?.row).toBe("reply-950");
  });

  // Value: protects "reopening starts at 1 of n" — the bar reopened with the kept
  // query takes the reader to the newest match, even when a row drawn meanwhile
  // turns out to hold none.
  it("lands a reopened search on the newest match", async () => {
    const { root, scroller, content, window } = installDom();
    const rows = Array.from({ length: 300 }, (_, index) =>
      index === 5 || index === 150 || index === 280 ? reply(index, `Ann note ${index}`) : reply(index),
    );
    const search = renderHarness(root, scroller, content, rows, () => undefined);
    scrollTo(scroller, scroller.scrollHeight);
    act(() => search.current?.openSearch());
    act(() => search.current?.setQuery("Ann"));
    await settleFrames();
    act(() => search.current?.step(1));
    await settleFrames();
    act(() => search.current?.step(1));
    await settleFrames();
    expect(activeMark()?.row).toBe("reply-5");
    act(() => search.current?.close());
    await settleFrames();

    const renamed = { ...reply(900, "Ask [@Ann](/u/0e7c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b)") } as TaskConversationItem;
    harness.searchItems = [...rows, renamed];
    const live = window.document.createElement("div");
    live.innerHTML = '<div data-conversation-item-id="reply-900"><p data-chat-search-body="">Ask @Bob Lee</p></div>';
    content.appendChild(live);
    act(() => renderTree("visible"));
    act(() => search.current?.openSearch());
    await settleFrames();
    expect(search.current?.total).toBe(3);
    expect(search.current?.activeIndex).toBe(0);
    expect(activeMark()?.row).toBe("reply-280");
  });

  // Value: protects "count == marks" while a row is drawn twice (a hand-over
  // between the live view and the timeline) — it is counted and marked once.
  it("counts and marks a row drawn twice once", async () => {
    const { root, scroller, content, window } = installDom();
    const search = renderHarness(root, scroller, content, [reply(1)], () => undefined);
    harness.searchItems = [reply(5, "Bob Lee"), reply(1)];
    const live = window.document.createElement("div");
    live.innerHTML =
      '<div data-conversation-item-id="reply-5"><p data-chat-search-body="">Bob Lee</p></div>' +
      '<div data-conversation-item-id="reply-5"><p data-chat-search-body="">Bob Lee and Bob Lee</p></div>';
    content.appendChild(live);
    act(() => renderTree("visible"));
    act(() => search.current?.openSearch());
    act(() => search.current?.setQuery("Bob Lee"));
    await settleFrames();
    expect(search.current?.total).toBe(1);
    expect(highlights.get(CHAT_SEARCH_MATCH_HIGHLIGHT)?.ranges).toHaveLength(1);
  });

  // Value: protects the reader's place when ⌘F is pressed again with the bar
  // open — Escape returns focus to where they were before searching (the
  // composer), not to a search control that disappears with the bar.
  it("returns focus to where the reader was before the first open", () => {
    const { root, scroller, content, window } = installDom();
    const search = renderHarness(root, scroller, content, [reply(1)], () => undefined);
    const composer = window.document.createElement("textarea");
    window.document.body.appendChild(composer);
    let focused: Element | null = composer as unknown as Element;
    Object.defineProperty(window.document, "activeElement", { configurable: true, get: () => focused });
    const composerFocus = mock(() => undefined);
    Object.defineProperty(composer, "focus", { configurable: true, value: composerFocus });

    act(() => search.current?.openSearch());
    // linkedom's input has no select(): a stand-in, as the browser's would.
    const field = search.current?.inputRef.current;
    if (field) Object.defineProperty(field, "select", { configurable: true, value: () => undefined });
    const step = root.querySelector('[data-testid="search-step"]') as unknown as Element;
    const stepFocus = mock(() => undefined);
    Object.defineProperty(step, "focus", { configurable: true, value: stepFocus });
    focused = step;
    act(() => search.current?.openSearch());
    act(() => search.current?.close());

    expect(composerFocus).toHaveBeenCalled();
    expect(stepFocus).not.toHaveBeenCalled();
  });

  // Value: protects two chats side by side — the highlight registry is one per
  // document, and one chat closing its search must not wipe the other's marks.
  it("keeps one search's marks when another search on the page closes", () => {
    installDom();
    const a = Symbol("a");
    const b = Symbol("b");
    const range = (label: string) => ({ toString: () => label }) as unknown as Range;
    paintChatSearchHighlights(a, [range("a1"), range("a2")], range("a2"));
    paintChatSearchHighlights(b, [range("b1")], range("b1"));
    expect(highlights.get(CHAT_SEARCH_MATCH_HIGHLIGHT)?.ranges.map(String)).toEqual(["a1", "a2", "b1"]);

    clearChatSearchHighlights(b);
    expect(highlights.get(CHAT_SEARCH_MATCH_HIGHLIGHT)?.ranges.map(String)).toEqual(["a1", "a2"]);
    expect(highlights.get(CHAT_SEARCH_ACTIVE_HIGHLIGHT)?.ranges.map(String)).toEqual(["a2"]);

    clearChatSearchHighlights(a);
    expect(highlights.has(CHAT_SEARCH_MATCH_HIGHLIGHT)).toBe(false);
  });

  // Value: protects native find outside the chat — only ⌘F/Ctrl+F from the chat's
  // own column (or nothing focused) opens the chat's search; a pane beside it, a
  // hidden chat and a second press from the search field keep the browser's find.
  it("takes the find shortcut only from the visible chat's column", () => {
    const { root, scroller, content, window, outside } = installDom();
    const search = renderHarness(root, scroller, content, [reply(1)], () => undefined);
    const press = (target: EventTarget) => {
      // linkedom has no KeyboardEvent: a cancelable Event carrying the same fields.
      const event = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), {
        key: "f",
        code: "KeyF",
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        getModifierState: () => false,
      });
      act(() => {
        target.dispatchEvent(event);
      });
      return event.defaultPrevented;
    };

    expect(press(outside)).toBe(false);
    expect(search.current?.open).toBe(false);

    expect(press(window.document.body)).toBe(true);
    expect(search.current?.open).toBe(true);

    const input = search.current?.inputRef.current;
    expect(input).toBeTruthy();
    if (input) expect(press(input)).toBe(false);

    act(() => search.current?.close());
    Object.defineProperty(scroller, "getClientRects", { configurable: true, value: () => [] });
    expect(press(window.document.body)).toBe(false);
    expect(search.current?.open).toBe(false);
  });
});

function renderHarness(
  root: HTMLElement,
  scroller: HTMLElement,
  content: HTMLElement,
  items: TaskConversationItem[],
  pauseFollowing: () => void,
): RefObject<ChatSearchController | null> {
  const controller = createRef<ChatSearchController>() as { current: ChatSearchController | null };
  harness.items = items;
  harness.searchItems = null;
  harness.content.current = content;
  function Harness() {
    const rowScrollerRef = useRef<ConversationRowScroller | null>(null);
    const search = useChatSearch({
      taskId: "task-1",
      items: harness.searchItems ?? harness.items,
      hasEarlier: false,
      scrollerRef: { current: scroller },
      contentRef: harness.content,
      rowScrollerRef,
      pauseFollowing,
      shortcutEnabled: true,
    });
    controller.current = search;
    return createElement(
      MemoryRouter,
      null,
      createElement(
        TooltipProvider,
        null,
        search.open ? createElement("input", { ref: search.inputRef, "data-testid": "search-field" }) : null,
        search.open ? createElement("button", { type: "button", "data-testid": "search-step" }) : null,
        createElement(TaskConversationTimeline, {
          state: taskState(harness.items),
          currentUser: null,
          fallbackModel: "gpt-5.5",
          activeSessionStatus: "idle",
          canEditTask: false,
          taskId: "task-1",
          onLoadEarlier: async () => {},
          onRetry: () => {},
          onResetMessage: async () => {},
          scrollerRef: { current: scroller },
          followsTail: false,
          rowScrollerRef,
        }),
      ),
    );
  }
  mountedRoot = createRoot(root);
  // A tab's page lives inside React's Activity, as the tab workspace keeps it.
  renderTree = (mode) => mountedRoot?.render(createElement(Activity, { mode }, createElement(Harness)));
  act(() => renderTree("visible"));
  return controller;
}

let renderTree: (mode: "visible" | "hidden") => void = () => {};

/** What the harness renders, changeable between renders: rows arriving later, a remounted transcript. */
const harness: {
  items: TaskConversationItem[];
  /** Search's own rows when they differ from the timeline's (both views); null = the timeline's. */
  searchItems: TaskConversationItem[] | null;
  content: { current: HTMLElement | null };
} = { items: [], searchItems: null, content: { current: null } };

/** The solid mark: the row it sits in and the text right after it, which tells two occurrences apart. */
function activeMark(): { row: string | null; after: string } | null {
  const range = highlights.get(CHAT_SEARCH_ACTIVE_HIGHLIGHT)?.ranges[0] as unknown as FakeRangeLike | undefined;
  if (!range) return null;
  const node = range.endContainer;
  return {
    row: node.parentElement?.closest("[data-conversation-item-id]")?.getAttribute("data-conversation-item-id") ?? null,
    after: (node.textContent ?? "").slice(range.endOffset),
  };
}

interface FakeRangeLike {
  endContainer: Node;
  endOffset: number;
}

/** Lets the jump's frames run: the row mounts, the scroll holds, the marks are painted. */
async function settleFrames(): Promise<void> {
  for (let frame = 0; frame < 8; frame += 1) await settle();
}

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

function installDom(): {
  root: HTMLElement;
  scroller: HTMLElement;
  content: HTMLElement;
  outside: HTMLElement;
  window: Window & typeof globalThis;
} {
  const { window } = parseHTML(
    '<!doctype html><html><body><main><section id="scroller"><div id="root"></div></section></main><aside><button id="outside">Files</button></aside></body></html>',
  );
  const globals = globalThis as unknown as Record<string, unknown>;
  class FakeHighlight {
    ranges: Range[];
    constructor(...ranges: Range[]) {
      this.ranges = ranges;
    }
  }
  Object.assign(globals, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLFormElement: window.HTMLFormElement,
    Element: window.Element,
    Node: window.Node,
    DOMParser: window.DOMParser,
    MutationObserver: window.MutationObserver,
    getComputedStyle: () => ({ animationName: "none", scrollPaddingTop: "0px" }),
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(callback, 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    CSS: { highlights },
    Highlight: FakeHighlight,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  // linkedom's Range has no setStart/setEnd: a range that reads back the text between its ends.
  class FakeRange {
    private start: [Node, number] | null = null;
    private end: [Node, number] | null = null;
    setStart(node: Node, offset: number) {
      this.start = [node, offset];
    }
    setEnd(node: Node, offset: number) {
      this.end = [node, offset];
    }
    get startContainer() {
      return this.start?.[0];
    }
    get endContainer() {
      return this.end?.[0];
    }
    get endOffset() {
      return this.end?.[1] ?? 0;
    }
    getBoundingClientRect() {
      return { top: 0, bottom: 20, left: 0, right: 100, width: 100, height: 20 };
    }
    toString() {
      if (!this.start || !this.end) return "";
      const [startNode, startOffset] = this.start;
      const [endNode, endOffset] = this.end;
      const startText = startNode.textContent ?? "";
      if (startNode === endNode) return startText.slice(startOffset, endOffset);
      return startText.slice(startOffset) + (endNode.textContent ?? "").slice(0, endOffset);
    }
  }
  (window.document as unknown as { createRange: () => FakeRange }).createRange = () => new FakeRange();
  const scroller = window.document.getElementById("scroller") as unknown as HTMLElement;
  const root = window.document.getElementById("root") as unknown as HTMLElement;
  const outside = window.document.getElementById("outside") as unknown as HTMLElement;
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
    scrollIntoView: { configurable: true, value: () => undefined },
  });
  Object.defineProperties(scroller, {
    clientHeight: { get: () => 600 },
    offsetHeight: { get: () => 600 },
    offsetWidth: { get: () => 800 },
    getClientRects: { configurable: true, value: () => [{}] },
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
  return { root, scroller, content: root, outside, window: window as unknown as Window & typeof globalThis };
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
    scrollTop: 0,
    followsTail: false,
  } as TaskConversationTaskState;
}

function reply(index: number, text = `Reply number ${index}`): TaskConversationItem {
  return {
    id: `reply-${index}`,
    epochIndex: 2,
    seq: index + 10,
    createdAt: "2026-07-27T12:00:00.000Z",
    type: "message",
    sourceSessionId: "session-codex",
    role: "assistant",
    text,
    model: null,
  };
}
