import { type CSSProperties, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useBreakpoint } from "../../hooks/use-breakpoint";
import { useModifierClickTabs } from "../../hooks/use-modifier-click-tabs";
import { usePointerDrag } from "../../hooks/use-pointer-drag";
import { splitViewTabs, viewTabOwners } from "../../lib/chat-view-tabs";
import { closeChatTab, closeViewTab } from "../../stores/close-chat-tabs";
import { TAB_STRIP_ATTR, useTabDragStore } from "../../stores/tab-drag-store";
import { dropEdgeAt, paneAt, type Rect, shownPanes } from "../../stores/tabs-layout";
import { canDropTab, type TabDescriptor, useTabsStore } from "../../stores/tabs-store";
import { Tabs, TabsList, TooltipProvider } from "../ui";
import { cn } from "../ui/cn";
import { PANE_ID_ATTR } from "./pane-attrs";
import { SPLIT_BASIS_REM, TAB_BASIS_REM, TAB_ID_ATTR, TAB_SLOT_ATTR, TabChip } from "./TabChip";
import { TabIcon } from "./TabIcon";
import { TabLauncher } from "./TabLauncher";
import { TabProjectFilter } from "./TabProjectFilter";
import { tabTitle } from "./tab-meta";
import { useSinglePane } from "./use-single-pane";
import { useStripOverflow } from "./use-strip-overflow";
import { useTabChat } from "./use-tab-chat";
import { useTabProjectFilter } from "./use-tab-project-filter";

/** How far below the strip the pointer must travel before a tab lifts off it toward the panes. */
export const LIFT_DISTANCE_PX = 14;

/** One motion curve for everything the strip moves, matching the panes. */
const EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
const MOVE_MS = 240;

/** How much nearer a place's centre must be than the current place's before a carried tab changes place. */
const REORDER_MARGIN_PX = 6;

/**
 * Where in the strip's order a carried tab lands, judged by the tab itself: the carried tab's own centre
 * against the centre of each place it could take (`places`, in strip order, as they will stand once it is
 * there). The nearest wins. Not judged by the pointer: a tab grabbed by its edge sits half its width away
 * from the pointer, and judging by the pointer would land it a place short of where it is seen to be. A
 * place must beat the current one by a margin, so a tab resting between two does not flip between them.
 */
export function dropPositionFor(center: number, places: readonly number[], current: number): number {
  let best = Math.min(Math.max(current, 0), Math.max(places.length - 1, 0));
  const distance = (position: number) => Math.abs((places[position] ?? Number.POSITIVE_INFINITY) - center);
  places.forEach((_, position) => {
    if (distance(position) < distance(best)) best = position;
  });
  const held = Math.min(Math.max(current, 0), Math.max(places.length - 1, 0));
  return best !== held && distance(held) - distance(best) < REORDER_MARGIN_PX ? held : best;
}

/**
 * Whether a dragged tab has left the strip for the panes below. Once lifted it
 * stays lifted until the pointer is back over the strip itself, so a pointer
 * hovering on the boundary does not flicker between the two.
 */
export function pointerLiftsTab(pointerY: number, stripBottom: number, lifted: boolean): boolean {
  return lifted ? pointerY > stripBottom - 4 : pointerY > stripBottom + LIFT_DISTANCE_PX;
}

type SlotBox = { index: number; center: number; left: number; right: number };

/** A chip's left edge as drawn — transforms and running animations included — within the strip's content. */
function visualLeft(el: HTMLElement, list: HTMLElement): number {
  return el.getBoundingClientRect().left - list.getBoundingClientRect().left + list.scrollLeft;
}

/**
 * FLIP motion for the strip: after any change to which tabs are open or their
 * order, every chip glides from where it was drawn to its new place, and a new
 * chip grows in. Positions are read as drawn, so a drop that lands mid-drag or
 * mid-animation continues from exactly where the eye last saw it.
 */
function useStripMotion(listRef: React.RefObject<HTMLElement | null>, orderKey: string, paused: boolean) {
  const positions = useRef<Map<string, number> | null>(null);
  const capture = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    const next = new Map<string, number>();
    for (const el of list.querySelectorAll<HTMLElement>(`[${TAB_ID_ATTR}]`)) {
      next.set(el.getAttribute(TAB_ID_ATTR) ?? "", visualLeft(el, list));
    }
    positions.current = next;
  }, [listRef]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `orderKey` is the trigger: motion runs when the set or order of tabs changes.
  useLayoutEffect(() => {
    const list = listRef.current;
    const before = positions.current;
    if (list && before && !paused) {
      for (const el of list.querySelectorAll<HTMLElement>(`[${TAB_ID_ATTR}]`)) {
        if (typeof el.animate !== "function") continue;
        const id = el.getAttribute(TAB_ID_ATTR) ?? "";
        const was = before.get(id);
        if (was === undefined) {
          el.animate(
            [
              { opacity: 0, transform: "scale(0.9)" },
              { opacity: 1, transform: "none" },
            ],
            { duration: MOVE_MS, easing: EASE_OUT },
          );
          continue;
        }
        const dx = was - visualLeft(el, list);
        if (Math.abs(dx) < 0.5) continue;
        el.animate([{ transform: `translateX(${dx}px)` }, { transform: "none" }], {
          duration: MOVE_MS,
          easing: EASE_OUT,
        });
      }
    }
    capture();
  }, [orderKey, paused, capture, listRef]);

  return capture;
}

/**
 * The highlight under the focused tab. It slides between tabs instead of
 * blinking from one to the next, and follows its tab while the strip reflows.
 */
function ActiveHighlight({
  listRef,
  activeTabId,
  hidden,
  orderKey,
}: {
  listRef: React.RefObject<HTMLElement | null>;
  activeTabId: string | null;
  hidden: boolean;
  orderKey: string;
}) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const placed = useRef(false);
  // A passive effect, not a layout one: the list is this component's parent, and its ref is not attached yet
  // when a child's layout effect first runs, so the first placement would find no list and never happen.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `orderKey` re-measures after tabs open, close or move.
  useEffect(() => {
    const list = listRef.current;
    const pill = ref.current;
    if (!list || !pill) return;
    // `slide`: the highlight glides to its tab (a tab was picked or moved). A tab that changes its own size (it
    // opens its close control under the pointer) is followed at once: gliding behind it would leave the control
    // sticking out of the highlight for as long as the glide takes.
    const measure = (slide: boolean) => {
      const chip =
        [...list.querySelectorAll<HTMLElement>(`[${TAB_ID_ATTR}]`)].find(
          (el) => el.getAttribute(TAB_ID_ATTR) === activeTabId,
        ) ?? null;
      if (!chip) {
        pill.style.opacity = "0";
        return;
      }
      // Layout position, not the drawn one: the highlight animates to where the
      // chip is going, alongside the chip's own glide.
      const first = !placed.current;
      pill.style.transition = first || !slide ? "none" : "";
      pill.style.transform = `translateX(${chip.offsetLeft}px)`;
      pill.style.width = `${chip.offsetWidth}px`;
      pill.style.opacity = "1";
      if (!slide) {
        // Commit the unanimated change before the transition is switched back on.
        void pill.offsetWidth;
        pill.style.transition = "";
      }
      placed.current = true;
    };
    measure(true);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measure(false));
    for (const el of list.querySelectorAll(`[${TAB_ID_ATTR}]`)) observer.observe(el);
    return () => observer.disconnect();
  }, [activeTabId, listRef, orderKey]);
  return (
    <span
      ref={ref}
      aria-hidden
      data-testid="tab-active-highlight"
      className={cn(
        "pointer-events-none absolute top-1 left-0 h-8 pointer-coarse:top-0 pointer-coarse:h-10 rounded-lg bg-muted shadow-xs transition-[transform,width,opacity] duration-[240ms] ease-[var(--ease-out)]",
        hidden && "!opacity-0",
      )}
    />
  );
}

/**
 * Where a pane carried up from the window will land as a tab: a caret in the gap
 * before the chip at `slot` (after the last chip when `slot` is past the end).
 */
function StripDropCaret({ listRef, slot }: { listRef: React.RefObject<HTMLElement | null>; slot: number }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  useLayoutEffect(() => {
    const list = listRef.current;
    const caret = ref.current;
    if (!list || !caret) return;
    const chips = [...list.querySelectorAll<HTMLElement>(`[${TAB_SLOT_ATTR}]`)].sort(
      (a, b) => Number(a.getAttribute(TAB_SLOT_ATTR)) - Number(b.getAttribute(TAB_SLOT_ATTR)),
    );
    const before = chips[slot];
    const last = chips[chips.length - 1];
    // Half the strip's gap-1 either side, so the caret sits in the gap itself.
    const x = before ? before.offsetLeft - 2 : last ? last.offsetLeft + last.offsetWidth + 2 : 0;
    caret.style.transform = `translateX(${x - 1}px)`;
  }, [listRef, slot]);
  return (
    <span
      ref={ref}
      aria-hidden
      data-testid="tab-strip-drop-caret"
      className="pointer-events-none absolute top-2 left-0 h-6 w-0.5 animate-in rounded-full bg-primary fade-in transition-transform duration-150 ease-[var(--ease-out)]"
    />
  );
}

/** The tab under the pointer while it is carried over the panes. */
function DragGhost({ tab, ghostRef }: { tab: TabDescriptor; ghostRef: React.RefObject<HTMLDivElement | null> }) {
  const chat = useTabChat(tab);
  return createPortal(
    <div ref={ghostRef} aria-hidden className="pointer-events-none fixed top-0 left-0 z-[70] will-change-transform">
      <div className="flex h-8 max-w-56 animate-in items-center gap-2 rounded-lg border bg-popover px-3 text-sm font-medium text-popover-foreground shadow-xl fade-in zoom-in-95 duration-150">
        <TabIcon tab={tab} chat={chat} />
        <span className="truncate">{tabTitle(tab, chat.task)}</span>
      </div>
    </div>,
    document.body,
  );
}

/**
 * The window's tab row. Memoized: it reads everything it shows from the tab
 * stores, so the shell re-rendering on a navigation does not redraw every chip.
 */
export const TabStrip = memo(function TabStrip() {
  const { isMobile } = useBreakpoint();
  useModifierClickTabs(!isMobile);
  const tabs = useTabsStore((state) => state.tabs);
  const activeTabId = useTabsStore((state) => state.activeTabId);
  const layout = useTabsStore((state) => state.layout);
  const focusedPaneId = useTabsStore((state) => state.focusedPaneId);
  // An upright iPad draws one pane at a time: a split's other tab reads as an
  // ordinary tab, one tap away, and a tab carried down stays a reorder, since a
  // split made here would not be on screen.
  const singlePane = useSinglePane();
  const singlePaneRef = useRef(singlePane);
  singlePaneRef.current = singlePane;
  const activateTab = useTabsStore((state) => state.activateTab);
  const reorderTab = useTabsStore((state) => state.reorderTab);
  const dropTab = useTabsStore((state) => state.dropTab);
  // A pane carried up by its handle, over the strip: it lands back here as a tab.
  const paneDropSlot = useTabDragStore((state) => (state.fromPaneId === null ? null : state.stripSlot));
  const paneCarried = useTabDragStore((state) => state.fromPaneId !== null);

  const stripRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const ghostRef = useRef<HTMLDivElement | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [lifted, setLifted] = useState(false);
  const [reorderToIndex, setReorderToIndex] = useState<number | null>(null);
  const gesture = useRef({
    from: null as number | null,
    tabId: null as string | null,
    startX: 0,
    scroll0: 0,
    grab: { x: 0, y: 0 },
    width: 0,
    lifted: false,
    to: null as number | null,
    slots: [] as SlotBox[],
    panes: [] as Array<{ id: string; rect: Rect }>,
    point: { x: 0, y: 0 },
  });

  const parkedLayouts = useTabsStore((state) => state.parkedLayouts);
  // A chat and its Preview or Files are one tab in the strip: the views ride on their chat's chip.
  const owners = useMemo(() => viewTabOwners(tabs), [tabs]);
  const chipOf = useCallback((tabId: string | null) => (tabId ? (owners.get(tabId) ?? tabId) : null), [owners]);
  const allChips = useMemo(
    () => tabs.map((tab, index) => ({ tab, index })).filter(({ tab }) => !owners.has(tab.id)),
    [tabs, owners],
  );
  const { projectKeys, projectFilter, chips } = useTabProjectFilter(tabs, allChips, chipOf(activeTabId));
  /** The chats that have a view open beside them, on screen or parked with the tab: each chip shows its view as a second half. */
  const splitViews = useMemo(
    () => splitViewTabs([layout, ...parkedLayouts], owners, activeTabId),
    [layout, parkedLayouts, owners, activeTabId],
  );
  const tabById = useMemo(() => new Map(tabs.map((tab) => [tab.id, tab] as const)), [tabs]);
  const activeChipId = chipOf(activeTabId);
  const visible = useMemo(
    () => new Set(shownPanes(layout, focusedPaneId, singlePane).map((pane) => chipOf(pane.tabId))),
    [layout, focusedPaneId, singlePane, chipOf],
  );
  const splitOpen = visible.size > 1;
  const orderKey = chips.map(({ tab }) => tab.id).join("|");
  // Tabs have no intrinsic width (each is sized by its basis), so the list is given the width its tabs would have
  // at full size, and shrinks them together from there.
  const listRem = chips.reduce((sum, { tab }) => sum + (splitViews.has(tab.id) ? SPLIT_BASIS_REM : TAB_BASIS_REM), 0);
  // Radix marks the selected trigger: a view's half when the focus is on it, the chat's chip otherwise.
  const selectedValue = activeTabId && [...splitViews.values()].includes(activeTabId) ? activeTabId : activeChipId;
  const captureMotion = useStripMotion(listRef, orderKey, draggingId !== null);
  const edges = useStripOverflow(listRef, activeChipId, orderKey);

  const placeGhost = useCallback((point: { x: number; y: number }) => {
    const ghost = ghostRef.current;
    if (!ghost) return;
    const { grab } = gesture.current;
    ghost.style.transform = `translate3d(${point.x - grab.x}px, ${point.y - grab.y}px, 0)`;
  }, []);

  const resetGesture = () => {
    const g = gesture.current;
    g.from = null;
    g.tabId = null;
    g.lifted = false;
    g.to = null;
    if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
    scrollFrame.current = null;
    listRef.current?.style.setProperty("--tab-drag-x", "0px");
    setDraggingId(null);
    setLifted(false);
    setReorderToIndex(null);
    useTabDragStore.getState().end();
  };

  /**
   * Moves the carried tab with the pointer and settles the place it would take. Everything is measured in
   * the strip's geometry from before the drag, shifted by how far the strip has scrolled since: the tabs
   * scroll with it, so the pointer is that much further along them.
   */
  const trackStrip = useCallback((point: { x: number; y: number }) => {
    const g = gesture.current;
    // The carried tab follows the pointer through a CSS variable, so moving
    // the pointer restyles one chip without re-rendering the strip.
    const self = g.slots.find((item) => item.index === g.from);
    const scrolled = (listRef.current?.scrollLeft ?? 0) - g.scroll0;
    const stripLeft = g.slots[0]?.left ?? 0;
    const stripRight = g.slots[g.slots.length - 1]?.right ?? 0;
    const offset = point.x + scrolled - g.startX;
    const clamped = self ? Math.min(Math.max(offset, stripLeft - self.left), stripRight - self.right) : offset;
    listRef.current?.style.setProperty("--tab-drag-x", `${clamped}px`);
    // Where it lands is judged by where the tab is drawn, not by where the pointer holds it.
    if (self) {
      const fromPosition = g.slots.indexOf(self);
      const others = g.slots.filter((item) => item !== self);
      // The centre of each place the tab could take: the others close up around it, so a place's centre is
      // the width of every other tab before it, and half the tab's own.
      const width = self.right - self.left;
      const gap = g.width - width;
      const places: number[] = [];
      let edge = stripLeft;
      for (let position = 0; position <= others.length; position += 1) {
        places.push(edge + width / 2);
        const next = others[position];
        if (next) edge += next.right - next.left + gap;
      }
      const currentSlot = g.to === null ? -1 : g.slots.findIndex((item) => item.index === g.to);
      const position = dropPositionFor(
        (self.left + self.right) / 2 + clamped,
        places,
        currentSlot < 0 ? fromPosition : currentSlot,
      );
      const slot = position === fromPosition ? self.index : (g.slots[position]?.index ?? self.index);
      if (slot !== g.to) {
        g.to = slot;
        setReorderToIndex(slot);
      }
    }
  }, []);

  /** Carrying a tab to either end of a strip that has outgrown the window scrolls it, so every place is in reach. */
  const scrollFrame = useRef<number | null>(null);
  const edgeScroll = useCallback(() => {
    if (scrollFrame.current !== null) return;
    const step = () => {
      scrollFrame.current = null;
      const g = gesture.current;
      const list = listRef.current;
      if (!list || g.from === null || g.lifted) return;
      const box = list.getBoundingClientRect();
      const zone = 48;
      const x = g.point.x;
      const pull =
        x < box.left + zone ? -(1 - (x - box.left) / zone) : x > box.right - zone ? 1 - (box.right - x) / zone : 0;
      if (pull === 0) return;
      const before = list.scrollLeft;
      list.scrollLeft += Math.min(Math.max(pull, -1), 1) * 14;
      if (list.scrollLeft !== before) trackStrip(g.point);
      scrollFrame.current = requestAnimationFrame(step);
    };
    scrollFrame.current = requestAnimationFrame(step);
  }, [trackStrip]);

  const drag = usePointerDrag({
    stopPressPropagation: false,
    onStart: (index, point) => {
      const g = gesture.current;
      const list = listRef.current;
      g.from = index;
      g.tabId = useTabsStore.getState().tabs[index]?.id ?? null;
      g.startX = point.x;
      g.scroll0 = list?.scrollLeft ?? 0;
      g.point = point;
      // Snapshot the strip's geometry before anything moves. Every later target
      // is computed from this, never from a hit test: the tabs are translated
      // during the drag, so hit testing them would feed the shift back into
      // itself and the strip would oscillate.
      g.slots = list
        ? [...list.querySelectorAll<HTMLElement>(`[${TAB_SLOT_ATTR}]`)]
            .map((el) => {
              const rect = el.getBoundingClientRect();
              return {
                index: Number.parseInt(el.getAttribute(TAB_SLOT_ATTR) ?? "", 10),
                center: rect.x + rect.width / 2,
                left: rect.x,
                right: rect.right,
              };
            })
            .filter((slot) => Number.isFinite(slot.index))
            .sort((a, b) => a.index - b.index)
        : [];
      const self = g.slots.find((slot) => slot.index === index);
      // Neighbours move aside by the carried tab's own width plus the strip's
      // gap, so a long title opens a gap as wide as it is.
      const gap = g.slots.length > 1 ? Math.max(0, (g.slots[1]?.left ?? 0) - (g.slots[0]?.right ?? 0)) : 0;
      g.width = self ? self.right - self.left + gap : 0;
      g.grab = { x: self ? point.x - self.left : 24, y: 16 };
      setDraggingId(g.tabId);
    },
    onOver: (_index, point) => {
      const g = gesture.current;
      g.point = point;
      const strip = stripRef.current?.getBoundingClientRect();
      const nowLifted =
        !singlePaneRef.current && Boolean(strip) && pointerLiftsTab(point.y, strip?.bottom ?? 0, g.lifted);
      if (nowLifted !== g.lifted) {
        g.lifted = nowLifted;
        setLifted(nowLifted);
        if (nowLifted) {
          g.to = null;
          setReorderToIndex(null);
          listRef.current?.style.setProperty("--tab-drag-x", "0px");
          g.panes = [...document.querySelectorAll<HTMLElement>(`[${PANE_ID_ATTR}]`)].map((el) => {
            const box = el.getBoundingClientRect();
            return {
              id: el.getAttribute(PANE_ID_ATTR) ?? "",
              rect: { x: box.x, y: box.y, width: box.width, height: box.height },
            };
          });
          if (g.tabId) useTabDragStore.getState().begin(g.tabId);
        } else {
          useTabDragStore.getState().end();
        }
      }
      if (g.lifted) {
        placeGhost(point);
        const pane = paneAt(point, g.panes);
        const edge = pane ? dropEdgeAt(pane.rect, point) : null;
        const state = useTabsStore.getState();
        useTabDragStore
          .getState()
          .setTarget(
            pane && edge && g.tabId && canDropTab(state, g.tabId, pane.id, edge) ? { paneId: pane.id, edge } : null,
          );
        return;
      }
      trackStrip(point);
      edgeScroll();
    },
    onEnd: (released) => {
      const g = gesture.current;
      if (g.lifted) {
        const target = useTabDragStore.getState().target;
        if (released && target && g.tabId) dropTab(g.tabId, target.paneId, target.edge);
        resetGesture();
        return;
      }
      const { from, to } = g;
      // Read where every chip is drawn before the order commits, so each one
      // glides from there — the carried tab from under the pointer.
      captureMotion();
      resetGesture();
      if (released && from !== null && to !== null) reorderTab(from, to);
    },
  });

  // Prev/next tab from the keyboard, the way a browser cycles its own tabs.
  useEffect(() => {
    if (isMobile) return;
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey) return;
      if (event.code !== "BracketLeft" && event.code !== "BracketRight") return;
      const state = useTabsStore.getState();
      // Chips only: a chat's views are on its chip, so cycling lands on chats, not on their Preview tabs.
      const owned = viewTabOwners(state.tabs);
      const chipTabs = state.tabs.filter(
        (tab) => !owned.has(tab.id) && (!state.shownChips || state.shownChips.includes(tab.id)),
      );
      const current = owned.get(state.activeTabId ?? "") ?? state.activeTabId;
      const index = chipTabs.findIndex((tab) => tab.id === current);
      if (index < 0 || chipTabs.length < 2) return;
      event.preventDefault();
      const step = event.code === "BracketRight" ? 1 : -1;
      const next = chipTabs[(index + step + chipTabs.length) % chipTabs.length];
      if (next) state.activateTab(next.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isMobile]);

  // Neighbours shift one width toward the carried tab's origin, opening the gap it will land in.
  const chipStyle = (index: number, tabId: string): CSSProperties | undefined => {
    const g = gesture.current;
    if (draggingId === null || g.from === null || lifted) return undefined;
    if (tabId === draggingId) return { transform: "translateX(var(--tab-drag-x, 0px))" };
    const to = reorderToIndex;
    if (to === null || to === g.from) return { transition: `transform ${MOVE_MS}ms ${EASE_OUT}` };
    const from = g.from;
    const shift = index > from && index <= to ? -g.width : index < from && index >= to ? g.width : 0;
    return {
      transform: shift ? `translateX(${shift}px)` : undefined,
      transition: `transform ${MOVE_MS}ms ${EASE_OUT}`,
    };
  };

  const draggingTab = draggingId ? tabs.find((tab) => tab.id === draggingId) : undefined;

  if (isMobile || tabs.length === 0) return null;
  return (
    <>
      <div
        ref={stripRef}
        {...{ [TAB_STRIP_ATTR]: "" }}
        className="app-region-drag relative z-40 min-w-0 bg-background/95 px-3 backdrop-blur-sm"
        data-testid="tab-strip"
        data-pane-drop={paneDropSlot === null ? undefined : ""}
      >
        {paneCarried && (
          <span
            aria-hidden
            className={cn(
              "pointer-events-none absolute inset-x-1 inset-y-0.5 rounded-lg border border-dashed transition-[opacity,background-color,border-color] duration-150 ease-[var(--ease-out)]",
              paneDropSlot === null ? "border-border opacity-60" : "border-primary/50 bg-primary/5 opacity-100",
            )}
          />
        )}
        <div className="flex min-w-0 items-center">
          <TabProjectFilter keys={projectKeys} filter={projectFilter} />
          <Tabs
            className="min-w-0 shrink"
            value={selectedValue ?? chips[0]?.tab.id ?? ""}
            onValueChange={(id) => activateTab(id)}
          >
            <TooltipProvider delayDuration={700} skipDelayDuration={400}>
              <TabsList
                ref={listRef}
                style={{ width: `${listRem}rem` }}
                variant="line"
                aria-label="Open tabs"
                className={cn(
                  "app-region-no-drag relative h-10 max-w-full justify-start overflow-y-hidden rounded-none p-0",
                  // Tabs shrink to share the room, so the list scrolls sideways only when even the smallest size
                  // does not fit. A travelling tab is translated, not laid out, so letting the list scroll would
                  // add a scrollbar for a tab that is about to snap back; the tabs under it must not react to
                  // the pointer either, or their widths would change while the places they are measured against
                  // stand still.
                  draggingId === null
                    ? "overflow-x-auto [scrollbar-width:none]"
                    : "pointer-events-none overflow-x-hidden [scrollbar-width:none]",
                  // A faded edge on the side that has more tabs behind it.
                  edges.left &&
                    edges.right &&
                    "[mask-image:linear-gradient(to_right,transparent,black_28px,black_calc(100%-28px),transparent)]",
                  edges.left && !edges.right && "[mask-image:linear-gradient(to_right,transparent,black_28px)]",
                  !edges.left && edges.right && "[mask-image:linear-gradient(to_left,transparent,black_28px)]",
                )}
              >
                <ActiveHighlight
                  listRef={listRef}
                  activeTabId={activeChipId}
                  hidden={draggingId !== null}
                  orderKey={orderKey}
                />
                {paneDropSlot !== null && <StripDropCaret listRef={listRef} slot={paneDropSlot} />}
                {chips.map(({ tab, index }) => (
                  <TabChip
                    key={tab.id}
                    tab={tab}
                    index={index}
                    state={tab.id === activeChipId ? "focused" : splitOpen && visible.has(tab.id) ? "visible" : "idle"}
                    view={tabById.get(splitViews.get(tab.id) ?? "") ?? null}
                    focusedHalf={activeTabId !== null && splitViews.get(tab.id) === activeTabId ? "view" : "chat"}
                    dragging={draggingId === tab.id ? (lifted ? "lifted" : "strip") : "none"}
                    closable={allChips.length > 1}
                    style={chipStyle(index, tab.id)}
                    drag={drag}
                    onActivate={activateTab}
                    onClose={closeChatTab}
                    onCloseView={closeViewTab}
                  />
                ))}
              </TabsList>
            </TooltipProvider>
          </Tabs>
          <TabLauncher />
        </div>
      </div>
      {draggingTab && lifted && (
        <DragGhostPlaced tab={draggingTab} ghostRef={ghostRef} place={() => placeGhost(gesture.current.point)} />
      )}
    </>
  );
});

/** Puts the ghost under the pointer on its first frame, before any move arrives. */
function DragGhostPlaced({
  tab,
  ghostRef,
  place,
}: {
  tab: TabDescriptor;
  ghostRef: React.RefObject<HTMLDivElement | null>;
  place: () => void;
}) {
  useLayoutEffect(() => place(), [place]);
  return <DragGhost tab={tab} ghostRef={ghostRef} />;
}
