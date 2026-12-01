import { measureElement, useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";
import {
  type FocusEvent,
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { TaskConversationItem } from "../../api/task-conversation";
import {
  CHAT_ROW_GAP_PX,
  CHAT_ROW_OVERSCAN,
  conversationRowIndexes,
  estimateConversationRowSize,
  recallConversationRowSizes,
  rememberConversationRowSizes,
  rowIndexOfKey,
  rowResizeMovesView,
} from "../../lib/chat-virtual-rows";
import { detectDownloadPlatform } from "../../lib/download-apps";
import { useTaskConversationStore } from "../../stores/task-conversation-store";

const IOS_WEBKIT = typeof navigator !== "undefined" && detectDownloadPlatform(navigator) === "ios";
const leaveScrollToTailFollow = () => false;
type ResizeKeep = NonNullable<Virtualizer<HTMLElement, HTMLDivElement>["shouldAdjustScrollPositionOnItemSizeChange"]>;
const keepRowsAboveTheView =
  (followsTailRef: RefObject<boolean>): ResizeKeep =>
  (item, _delta, instance) =>
    rowResizeMovesView({
      start: item.start,
      end: item.end,
      firstMeasure: !instance.itemSizeCache.has(item.key),
      viewTop: (instance.scrollOffset ?? 0) + instance.scrollAdjustments,
      followsTail: followsTailRef.current,
    });

/**
 * Scrolls the windowed history to a row that may not be mounted. The jump is
 * instant: the rows on the way are unmeasured, and the corrections made as
 * they mount would cut a smooth scroll short halfway.
 */
export interface ConversationRowScroller {
  scrollToItem: (itemId: string) => boolean;
}

interface UseConversationVirtualizerInput {
  taskId: string;
  rows: readonly TaskConversationItem[];
  dayLabels: readonly (string | null)[];
  scrollerRef: RefObject<HTMLElement | null>;
  listRef: RefObject<HTMLDivElement | null>;
  rowScrollerRef: RefObject<ConversationRowScroller | null> | undefined;
  /** For a merged row, the ids of the stored rows it sums: the first row stays findable when an older page changes its id. */
  rowAliasIds?: ReadonlyMap<string, readonly string[]> | undefined;
  /** The chat follows its latest message: tail-follow alone moves the view. */
  followsTail: boolean;
}

interface UseConversationVirtualizer {
  virtualizer: Virtualizer<HTMLElement, HTMLDivElement>;
  /** Focus entering a row pins it, so the row the reader is working in never unmounts under them. */
  onRowFocus: (event: FocusEvent<HTMLDivElement>) => void;
  /** Focus leaving the list lets the pinned row go, so it can unmount once it is far from the view. */
  onRowBlur: (event: FocusEvent<HTMLDivElement>) => void;
}

/**
 * Mounts only the history rows near the view. Heights are measured as rows
 * mount; when a row above the view turns out taller or shorter than guessed,
 * the library moves the scroll in the same commit, so the row being read
 * stays put and tail-follow's own anchor sees no drift. On iOS the library
 * would defer that move until a fling ends, after tail-follow has already
 * corrected the same drift, and the late move would jump the reader: there
 * tail-follow is the only owner, as it is everywhere while the chat follows
 * its latest message. An earlier page arriving above, and the space above the
 * list changing, are kept here.
 */
export function useConversationVirtualizer({
  taskId,
  rows,
  dayLabels,
  scrollerRef,
  listRef,
  rowScrollerRef,
  rowAliasIds,
  followsTail,
}: UseConversationVirtualizerInput): UseConversationVirtualizer {
  const [scrollMargin, setScrollMargin] = useState(0);
  const [pinnedKey, setPinnedKey] = useState<string | null>(null);
  const [initialRowSizes] = useState(() => recallConversationRowSizes(taskId));
  // The scroller belongs to an ancestor, whose ref attaches after this
  // component's layout effects: the library's first look finds no scroller.
  // Once it exists, render again so the library connects to it.
  const [, setScrollerSeen] = useState<HTMLElement | null>(null);
  useEffect(() => setScrollerSeen(scrollerRef.current));
  const getItemKey = useCallback((index: number) => rows[index]?.id ?? index, [rows]);
  const pinnedIndex = useMemo(
    () => (pinnedKey === null ? null : rows.findIndex((row) => row.id === pinnedKey)),
    [pinnedKey, rows],
  );
  const rangeExtractor = useCallback(
    (range: Parameters<typeof conversationRowIndexes>[0]) => conversationRowIndexes(range, pinnedIndex),
    [pinnedIndex],
  );
  const virtualizer = useVirtualizer<HTMLElement, HTMLDivElement>({
    count: rows.length,
    getScrollElement: () => scrollerRef.current,
    getItemKey,
    estimateSize: (index) => {
      const row = rows[index];
      return row ? estimateConversationRowSize(row, Boolean(dayLabels[index])) : 0;
    },
    measureElement: (element, entry, instance) => {
      const size = measureElement(element, entry, instance);
      if (size > 0) return size;
      // Comment and edit modes hide the chat with CSS: its rows report zero
      // and must keep the height they have when shown.
      const key = getItemKey(instance.indexFromElement(element));
      return instance.itemSizeCache.get(key) ?? size;
    },
    overscan: CHAT_ROW_OVERSCAN,
    gap: CHAT_ROW_GAP_PX,
    scrollMargin,
    initialMeasurementsCache: initialRowSizes,
    // Until the scroller is measured, assume it fills the window, so the first paint already has rows.
    initialRect: { width: 0, height: typeof window === "undefined" ? 800 : window.innerHeight || 800 },
    // A chat opens on its latest rows, or where the reader left it: the first
    // render mounts those instead of the oldest page.
    initialOffset: () => {
      const remembered = useTaskConversationStore.getState().tasks[taskId];
      return remembered && !remembered.followsTail ? remembered.scrollTop : Number.MAX_SAFE_INTEGER;
    },
    rangeExtractor,
  });

  const followsTailRef = useRef(followsTail);
  followsTailRef.current = followsTail;
  const [keepRows] = useState(() => keepRowsAboveTheView(followsTailRef));
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = IOS_WEBKIT ? leaveScrollToTailFollow : keepRows;

  // An earlier page arrived above: the rows on screen moved down by its
  // height. The window follows them in this render, so the rows the reader
  // was on mount (and the page's anchor correction finds them); the scroller
  // follows before paint.
  const firstKeyRef = useRef(rows[0]?.id);
  const prependedRef = useRef(false);
  const firstKey = rows[0]?.id;
  if (firstKey !== firstKeyRef.current) {
    const previousFirstIndex = rowIndexOfKey(rows, firstKeyRef.current, rowAliasIds);
    firstKeyRef.current = firstKey;
    if (previousFirstIndex > 0 && virtualizer.scrollOffset !== null) {
      virtualizer.getTotalSize();
      const measurements = virtualizer.measurementsCache;
      const shift = (measurements[previousFirstIndex]?.start ?? 0) - (measurements[0]?.start ?? 0);
      virtualizer.scrollOffset += shift;
      prependedRef.current = true;
    }
  }
  useLayoutEffect(() => {
    if (!prependedRef.current) return;
    prependedRef.current = false;
    // The library's own offset: it already includes any move made as new rows were measured in this commit.
    const scroller = scrollerRef.current;
    if (scroller && virtualizer.scrollOffset !== null) scroller.scrollTop = virtualizer.scrollOffset;
  });

  // The list starts below the history start and any recovery notice. When
  // that space changes, the rows move with the list: the scroll moves the same
  // distance so the row being read stays put, as browser scroll anchoring did
  // before rows were positioned by the list.
  const measuredMarginRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const list = listRef.current;
    const scroller = scrollerRef.current;
    if (!list || !scroller || scroller.offsetParent === null) return;
    const margin = Math.round(
      list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop,
    );
    const previous = measuredMarginRef.current;
    measuredMarginRef.current = margin;
    if (previous === margin) return;
    if (previous !== null && scroller.scrollTop > Math.min(previous, margin)) scroller.scrollTop += margin - previous;
    setScrollMargin(margin);
  });

  useEffect(() => () => rememberConversationRowSizes(taskId, virtualizer.takeSnapshot()), [taskId, virtualizer]);

  useImperativeHandle(
    rowScrollerRef,
    () => ({
      scrollToItem: (itemId) => {
        const index = rows.findIndex((row) => row.id === itemId);
        if (index < 0) return false;
        virtualizer.scrollToIndex(index, { align: "center" });
        return true;
      },
    }),
    [rows, virtualizer],
  );

  const onRowFocus = useCallback(
    (event: FocusEvent<HTMLDivElement>) => {
      const index = event.target.closest<HTMLElement>("[data-index]")?.dataset.index;
      const key = index === undefined ? undefined : rows[Number(index)]?.id;
      if (key !== undefined) setPinnedKey(key);
    },
    [rows],
  );
  const onRowBlur = useCallback((event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null;
    if (!next || !event.currentTarget.contains(next)) setPinnedKey(null);
  }, []);

  return { virtualizer, onRowFocus, onRowBlur };
}
