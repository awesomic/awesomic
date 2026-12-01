import { type RefObject, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import type { TaskConversationItem } from "../../api/task-conversation";
import {
  activeChatSearchIndex,
  type ChatSearchMatch,
  chatSearchMatchKey,
  chatSearchMatchRow,
  chatSearchPattern,
  findChatSearchMatches,
  isChatSearchShortcut,
  stepChatSearchIndex,
} from "../../lib/chat-search";
import { isApplePlatform } from "../task/chat-view-shortcuts";
import {
  chatSearchRanges,
  clearChatSearchHighlights,
  mountedChatSearchBodies,
  paintChatSearchHighlights,
  readChatSearchBody,
  revealHorizontally,
} from "./chat-search-highlight";
import type { ConversationRowScroller } from "./use-conversation-virtualizer";

const NO_MATCHES: readonly ChatSearchMatch[] = [];
const NO_ITEMS_BY_ID: ReadonlyMap<string, TaskConversationItem> = new Map();
/** How long a jump waits, in frames, for the row to mount and the scroll to settle before marking it anyway. */
const JUMP_MAX_FRAMES = 60;
/** Frames the scroll must hold still: the row scroller's own correction loop has ended by then. */
const JUMP_SETTLED_FRAMES = 2;

export interface ChatSearchController {
  open: boolean;
  query: string;
  /** The query the count is for: it trails the typed one by a render in a long chat. */
  matchedQuery: string;
  /** Matches in the loaded history. */
  total: number;
  /** The active match, 0 being the newest; -1 without matches. */
  activeIndex: number;
  /** Older pages exist that are not loaded yet, so they are not searched. */
  hasEarlier: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  openSearch: () => void;
  close: () => void;
  setQuery: (query: string) => void;
  /** 1 steps to the next older match, -1 to the next newer one; both wrap. */
  step: (direction: 1 | -1) => void;
}

interface UseChatSearchInput {
  taskId: string;
  /**
   * The loaded rows either view draws (`chatSearchItems`), not only the
   * timeline's: a turn the live view owns is drawn there, and is found there too.
   */
  items: readonly TaskConversationItem[];
  hasEarlier: boolean;
  scrollerRef: RefObject<HTMLElement | null>;
  /** Holds the drawn rows; matches are marked only inside it. */
  contentRef: RefObject<HTMLElement | null>;
  /** Scrolls the windowed history to a row that may not be mounted. */
  rowScrollerRef: RefObject<ConversationRowScroller | null>;
  /** A jump is the reader leaving the tail: following stops, as for a checkpoint jump. */
  pauseFollowing: () => void;
  /** Only the chat in the focused pane answers ⌘F / Ctrl+F. */
  shortcutEnabled: boolean;
}

/**
 * Search inside the open chat: ⌘F / Ctrl+F (or the chat menu) opens it, the
 * loaded history is matched from the store, and each step jumps to its match —
 * mounting the row first when the window has not drawn it — then marks every
 * drawn match and the active one. A second ⌘F from the search field is left to
 * the browser's own find.
 */
export function useChatSearch({
  taskId,
  items,
  hasEarlier,
  scrollerRef,
  contentRef,
  rowScrollerRef,
  pauseFollowing,
  shortcutEnabled,
}: UseChatSearchInput): ChatSearchController {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [searchedTaskId, setSearchedTaskId] = useState(taskId);
  if (searchedTaskId !== taskId) {
    // Another chat opened in this page: its search starts closed and empty.
    setSearchedTaskId(taskId);
    setOpen(false);
    setQuery("");
    setActiveKey(null);
  }

  // A row the reader has seen is counted from its drawn text (read as the marks
  // read it), so the count and the marks cannot disagree; a revision re-counts
  // when a drawn row's text changes.
  const [drawnText] = useState(() => new WeakMap<TaskConversationItem, string>());
  const [drawnRevision, setDrawnRevision] = useState(0);
  // Typing stays responsive in a long chat: matching follows the keystrokes.
  const deferredQuery = useDeferredValue(query);
  const pattern = useMemo(() => chatSearchPattern(deferredQuery), [deferredQuery]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: drawnRevision re-counts after a drawn row's text changed in `drawnText`.
  const matches = useMemo(
    () => (open ? findChatSearchMatches(items, deferredQuery, (item) => drawnText.get(item)) : NO_MATCHES),
    [open, items, deferredQuery, drawnText, drawnRevision],
  );
  const matchedIds = useMemo(() => new Set(matches.map((match) => match.itemId)), [matches]);
  const itemById = useMemo(
    () => (open ? new Map(items.map((item) => [item.id, item])) : NO_ITEMS_BY_ID),
    [open, items],
  );
  // The list the reader last saw for this query, and where they were in it: if
  // their match disappears, the next older one still listed takes over. A new
  // query has none, and a reader at the top stays at the top: both get the newest match.
  const shownRef = useRef<{ query: string; matches: readonly ChatSearchMatch[]; index: number } | null>(null);
  const shown = shownRef.current?.query === deferredQuery ? shownRef.current : undefined;
  const activeIndex = activeChatSearchIndex(matches, activeKey, shown);
  useEffect(() => {
    shownRef.current = { query: deferredQuery, matches, index: activeIndex };
  });
  const activeMatch = matches[activeIndex] ?? null;
  const activeMatchKey = activeMatch ? chatSearchMatchKey(activeMatch) : null;
  // The transcript element on the page now: a remount (a view switch, a rebuilt
  // panel) replaces it, and the marks must follow the new one.
  const [contentElement, setContentElement] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (contentRef.current !== contentElement) setContentElement(contentRef.current);
  });

  const inputRef = useRef<HTMLInputElement>(null);
  // The imperative steps below read the latest inputs here, so they keep one
  // identity: the query effect must re-run for a new query, not a new callback.
  const latest = useRef({
    open,
    matches,
    matchedIds,
    itemById,
    pattern,
    activeIndex,
    activeMatch,
    pauseFollowing,
    scrollerRef,
    contentRef,
    rowScrollerRef,
  });
  latest.current = {
    open,
    matches,
    matchedIds,
    itemById,
    pattern,
    activeIndex,
    activeMatch,
    pauseFollowing,
    scrollerRef,
    contentRef,
    rowScrollerRef,
  };
  // This search's own marks in the document-wide highlight registry.
  const [owner] = useState(() => Symbol("chat-search"));
  const jumpFrameRef = useRef<number | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  // The query the reader was last taken to, and whether it had a match to land
  // on: a hidden tab coming back re-runs effects and must not move the reader
  // off the match they stepped to, while a first match arriving after the query
  // (an earlier page, a settled reply) still takes them to it.
  const jumpedForRef = useRef<{ pattern: RegExp | null; landed: boolean } | null>(null);

  /**
   * Reads every drawn row's text (what it is counted from once seen), marks every
   * drawn match, and returns the active match's range when its row is drawn.
   */
  const paint = useCallback(
    (active: ChatSearchMatch | null): Range | null => {
      const { matchedIds, itemById, pattern, contentRef } = latest.current;
      const content = contentRef.current;
      if (!content || !pattern) {
        clearChatSearchHighlights(owner);
        return null;
      }
      const ranges: Range[] = [];
      let activeRange: Range | null = null;
      let drawnChanged = false;
      // A row is counted and marked from its first drawn body only: two bodies for
      // one item (a hand-over between the views) must not flip its drawn text every
      // paint, nor show more marks than the count.
      const seenRows = new Set<string>();
      for (const { itemId, body } of mountedChatSearchBodies(content)) {
        if (seenRows.has(itemId)) continue;
        seenRows.add(itemId);
        // One read of the row serves both its count and its marks.
        const read = readChatSearchBody(body);
        const item = itemById.get(itemId);
        if (item && drawnText.get(item) !== read.text) {
          drawnText.set(item, read.text);
          drawnChanged = true;
        }
        if (!matchedIds.has(itemId)) continue;
        const rowRanges = chatSearchRanges(read, pattern);
        ranges.push(...rowRanges);
        // Until the re-count after a changed row lands, the row's last drawn occurrence stands in.
        if (active?.itemId === itemId)
          activeRange = rowRanges[Math.min(active.occurrence, rowRanges.length - 1)] ?? null;
      }
      paintChatSearchHighlights(owner, ranges, activeRange);
      if (drawnChanged) setDrawnRevision((revision) => revision + 1);
      return activeRange;
    },
    [owner, drawnText],
  );

  const cancelJump = useCallback(() => {
    if (jumpFrameRef.current !== null) cancelAnimationFrame(jumpFrameRef.current);
    jumpFrameRef.current = null;
  }, []);

  /**
   * Marks the match and brings it to the middle of the view when it is not
   * already in sight. Moving the view is the reader leaving the tail, so
   * following stops then — and only then: a match already in sight while a
   * turn runs leaves the chat following.
   */
  const settle = useCallback(
    (match: ChatSearchMatch) => {
      const { scrollerRef, contentRef, pauseFollowing } = latest.current;
      const scroller = scrollerRef.current;
      const range = paint(match);
      if (!scroller) return;
      const rect = range?.getBoundingClientRect();
      // A range that is not laid out (zero box) cannot be centred; its row can.
      if (range && rect && (rect.width > 0 || rect.height > 0)) {
        revealRect(scroller, rect, inputRef.current?.closest('[role="search"]') ?? null, pauseFollowing);
        revealHorizontally(range, scroller);
        return;
      }
      const content = contentRef.current;
      const body = content ? mountedChatSearchBodies(content).find((entry) => entry.itemId === match.itemId) : null;
      if (!body) return;
      pauseFollowing();
      body.body.scrollIntoView({ block: "nearest" });
    },
    [paint],
  );

  const jumpTo = useCallback(
    (match: ChatSearchMatch) => {
      cancelJump();
      const { pauseFollowing, scrollerRef, contentRef, rowScrollerRef } = latest.current;
      const isMounted = () => {
        const content = contentRef.current;
        return Boolean(content && mountedChatSearchBodies(content).some((entry) => entry.itemId === match.itemId));
      };
      if (isMounted()) {
        settle(match);
        return;
      }
      if (!rowScrollerRef.current?.scrollToItem(match.itemId)) {
        paint(match);
        return;
      }
      // The row was outside the window and the view moved: following stops, before
      // the scroll event reaches the tail-follow handler.
      pauseFollowing();
      // The row scroller mounts the row and corrects its estimate over a few
      // frames; the match is measured once the row is drawn and the scroll holds.
      let frames = 0;
      let stillFrames = 0;
      let lastTop: number | null = null;
      const tick = () => {
        jumpFrameRef.current = null;
        const scroller = scrollerRef.current;
        if (!scroller) return;
        frames += 1;
        stillFrames = scroller.scrollTop === lastTop ? stillFrames + 1 : 0;
        lastTop = scroller.scrollTop;
        if ((isMounted() && stillFrames >= JUMP_SETTLED_FRAMES) || frames >= JUMP_MAX_FRAMES) {
          settle(match);
          return;
        }
        jumpFrameRef.current = requestAnimationFrame(tick);
      };
      jumpFrameRef.current = requestAnimationFrame(tick);
    },
    [cancelJump, paint, settle],
  );

  // A new query lands on its newest match, as the count's "1 of n" says. Rows
  // arriving live change the matches but not the query, and a hidden tab coming
  // back re-runs this effect with the same query: the reader stays put — unless
  // the query had nothing to land on yet, and its first match just arrived.
  const hasMatches = matches.length > 0;
  useEffect(() => {
    if (!open) {
      jumpedForRef.current = null;
      return;
    }
    const jumped = jumpedForRef.current;
    if (jumped?.pattern === pattern && (jumped.landed || !hasMatches)) return;
    const newest = latest.current.matches[0] ?? null;
    jumpedForRef.current = { pattern, landed: newest !== null };
    setActiveKey(newest ? chatSearchMatchKey(newest) : null);
    if (newest) jumpTo(newest);
    else {
      cancelJump();
      paint(null);
    }
  }, [open, pattern, hasMatches, jumpTo, cancelJump, paint]);

  // Rows mount and unmount as the reader scrolls, and a live reply grows:
  // the marks follow whatever is drawn, in the transcript on the page now.
  // Keyed by the active match's key, so a live update that leaves it in place
  // does not re-subscribe; and by the drawn-text revision, so a row the
  // re-count just added is marked at once (the next read finds the same text,
  // so it settles after one more paint).
  // biome-ignore lint/correctness/useExhaustiveDependencies: activeMatchKey and drawnRevision are the repaint triggers; the match itself is read from `latest`.
  useEffect(() => {
    const content = contentElement;
    if (!open || !content || !pattern) return;
    let frame: number | null = null;
    // A closed search must never paint again, or its marks would outlive it in
    // the shared registry. Browsers drop queued records on `disconnect`; some
    // DOMs (linkedom, in tests) still deliver them, so the flag holds either way.
    let live = true;
    const repaint = () => {
      if (frame !== null || !live) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        if (live) paint(latest.current.activeMatch);
      });
    };
    repaint();
    const observer = new MutationObserver(repaint);
    observer.observe(content, { childList: true, subtree: true, characterData: true });
    return () => {
      live = false;
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [open, pattern, activeMatchKey, drawnRevision, paint, contentElement]);

  // The row the reader was taken to can turn out, once drawn, to hold no match
  // (a stored name the page shows as another), or lose it: the selection moves
  // to the next older match the reader last saw that is still listed (a new query: its newest)
  // and the reader is taken there rather than left on an unmarked row.
  useEffect(() => {
    if (!open || activeKey === null || activeMatchKey === null) return;
    if (chatSearchMatchRow(activeKey) === chatSearchMatchRow(activeMatchKey)) return;
    const next = latest.current.activeMatch;
    if (!next) return;
    setActiveKey(activeMatchKey);
    jumpTo(next);
  }, [open, activeKey, activeMatchKey, jumpTo]);

  useEffect(() => {
    if (open) return;
    cancelJump();
    clearChatSearchHighlights(owner);
  }, [open, cancelJump, owner]);
  useEffect(
    () => () => {
      cancelJump();
      clearChatSearchHighlights(owner);
    },
    [cancelJump, owner],
  );

  const openSearch = useCallback(() => {
    const scroller = latest.current.scrollerRef.current;
    // Comment and edit modes hide the chat (its menu stays): a bar there would be invisible.
    if (!scroller || scroller.getClientRects().length === 0) return;
    // Only the first open records where the reader was: with the bar already open,
    // focus sits on a search control that disappears when the bar closes.
    const focused = document.activeElement as HTMLElement | null;
    if (!latest.current.open && focused && focused !== document.body) restoreFocusRef.current = focused;
    setOpen(true);
    // Already open: take focus back to the field, its text selected for a new query.
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const close = useCallback(() => {
    setOpen(false);
    const restore = restoreFocusRef.current;
    restoreFocusRef.current = null;
    if (restore?.isConnected) restore.focus({ preventScroll: true });
  }, []);

  const step = useCallback(
    (direction: 1 | -1) => {
      const { matches, activeIndex } = latest.current;
      const next = matches[stepChatSearchIndex(Math.max(activeIndex, 0), matches.length, direction)];
      if (!next) return;
      setActiveKey(chatSearchMatchKey(next));
      jumpTo(next);
    },
    [jumpTo],
  );

  useEffect(() => {
    if (!shortcutEnabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isChatSearchShortcut(event, isApplePlatform())) return;
      const scroller = latest.current.scrollerRef.current;
      // Comment and edit modes hide the chat with CSS; the page's ⌘F is the browser's then.
      if (!scroller || scroller.getClientRects().length === 0) return;
      const target = event.target as Node | null;
      // ⌘F again from the search field hands over to the browser's own find.
      if (target !== null && target === inputRef.current) return;
      // Only from the chat's own column (the transcript, header, composer) or with
      // nothing focused: a pane beside the chat or a dialog keeps the browser's find.
      const column = scroller.closest("main") ?? scroller;
      const doc = scroller.ownerDocument;
      if (target !== doc.body && target !== doc.documentElement && !(target !== null && column.contains(target)))
        return;
      event.preventDefault();
      openSearch();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [shortcutEnabled, openSearch]);

  return {
    open,
    query,
    matchedQuery: deferredQuery,
    total: matches.length,
    activeIndex,
    hasEarlier,
    inputRef,
    openSearch,
    close,
    setQuery,
    step,
  };
}

/**
 * Centres a match that is out of sight. The view's top is below the phone's
 * floating header (the scroller's scroll-padding) and below the search bar
 * floating over the chat, so a match under either counts as out of sight.
 */
function revealRect(scroller: HTMLElement, rect: DOMRect, searchBar: Element | null, beforeMove: () => void): void {
  const box = scroller.getBoundingClientRect();
  const paddingTop = Number.parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0;
  const barBottom = searchBar?.getBoundingClientRect().bottom ?? box.top;
  const top = Math.max(box.top + paddingTop, barBottom);
  if (rect.top >= top && rect.bottom <= box.bottom) return;
  beforeMove();
  scroller.scrollTop += rect.top + rect.height / 2 - (top + box.bottom) / 2;
}
