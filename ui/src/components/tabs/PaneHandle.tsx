import { GripVerticalIcon, XIcon } from "lucide-react";
import { type ReactNode, useCallback, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePointerDrag } from "../../hooks/use-pointer-drag";
import { TABLET_TOUCH_REVEAL } from "../../lib/tablet-touch";
import { closeChatPane } from "../../stores/close-chat-tabs";
import { stripSlotAt, TAB_STRIP_ATTR, useTabDragStore } from "../../stores/tab-drag-store";
import { dropEdgeAt, paneAt, type Rect } from "../../stores/tabs-layout";
import { canMovePane, type TabDescriptor, useTabsStore } from "../../stores/tabs-store";
import { Button } from "../ui";
import { cn } from "../ui/cn";
import { PANE_HANDLE_ATTR, PANE_ID_ATTR } from "./pane-attrs";
import { TAB_SLOT_ATTR } from "./TabChip";
import { TabIcon } from "./TabIcon";
import { tabTitle } from "./tab-meta";
import { useTabChat } from "./use-tab-chat";

/** How far below the strip a carried pane still counts as over it, so the target is easy to hit. */
const STRIP_REACH_PX = 12;
const SETTLE_MS = 200;
const EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";

type Gesture = {
  origin: { x: number; y: number };
  grab: { x: number; y: number };
  point: { x: number; y: number };
  panes: Array<{ id: string; rect: Rect }>;
  strip: Rect | null;
  chipCenters: number[];
  /** The tabs-array index of each chip in `chipCenters`: a chat's views have no chip of their own. */
  chipSlots: number[];
};

const toRect = (box: DOMRect): Rect => ({ x: box.x, y: box.y, width: box.width, height: box.height });

/**
 * The grip on a split pane's top edge. Carry it onto another pane to move the
 * pane there (an edge splits, the centre swaps the two), onto the tab strip to
 * put it back as a tab, or press its X to close the pane. Releasing anywhere
 * else — or Escape — settles it back where it came from.
 */
export function PaneHandle({ paneId, tab }: { paneId: string; tab: TabDescriptor }): ReactNode {
  const chat = useTabChat(tab);
  const title = tabTitle(tab, chat.task);
  const carrying = useTabDragStore((state) => state.fromPaneId === paneId);
  const handleRef = useRef<HTMLDivElement | null>(null);
  const ghostRef = useRef<HTMLDivElement | null>(null);
  const [ghost, setGhost] = useState<"off" | "carry" | "settle">("off");
  const gesture = useRef<Gesture>({
    origin: { x: 0, y: 0 },
    grab: { x: 0, y: 0 },
    point: { x: 0, y: 0 },
    panes: [],
    strip: null,
    chipCenters: [],
    chipSlots: [],
  });

  const placeGhost = useCallback(() => {
    const el = ghostRef.current;
    if (!el) return;
    const { point, grab } = gesture.current;
    el.style.transform = `translate3d(${point.x - grab.x}px, ${point.y - grab.y}px, 0)`;
  }, []);

  const drag = usePointerDrag({
    stopPressPropagation: false,
    onStart: (_index, point) => {
      const g = gesture.current;
      const box = handleRef.current?.getBoundingClientRect();
      g.origin = { x: box?.x ?? point.x, y: box?.y ?? point.y };
      g.grab = { x: point.x - g.origin.x, y: point.y - g.origin.y };
      g.point = point;
      // Geometry is measured once: the panes and the strip do not move while a pane is carried.
      g.panes = [...document.querySelectorAll<HTMLElement>(`[${PANE_ID_ATTR}]`)].map((el) => ({
        id: el.getAttribute(PANE_ID_ATTR) ?? "",
        rect: toRect(el.getBoundingClientRect()),
      }));
      const strip = document.querySelector<HTMLElement>(`[${TAB_STRIP_ATTR}]`);
      g.strip = strip ? toRect(strip.getBoundingClientRect()) : null;
      const chips = strip
        ? [...strip.querySelectorAll<HTMLElement>(`[${TAB_SLOT_ATTR}]`)].sort(
            (a, b) => Number(a.getAttribute(TAB_SLOT_ATTR)) - Number(b.getAttribute(TAB_SLOT_ATTR)),
          )
        : [];
      g.chipSlots = chips.map((el) => Number(el.getAttribute(TAB_SLOT_ATTR)));
      g.chipCenters = chips.map((el) => {
        const chip = el.getBoundingClientRect();
        return chip.x + chip.width / 2;
      });
      useTabDragStore.getState().begin(tab.id, paneId);
      setGhost("carry");
    },
    onOver: (_index, point) => {
      const g = gesture.current;
      g.point = point;
      placeGhost();
      const drag = useTabDragStore.getState();
      const { strip } = g;
      if (strip && point.y <= strip.y + strip.height + STRIP_REACH_PX) {
        drag.setStripSlot(stripSlotAt(point.x, g.chipCenters));
        return;
      }
      drag.setStripSlot(null);
      const pane = paneAt(point, g.panes);
      const edge = pane ? dropEdgeAt(pane.rect, point) : null;
      drag.setTarget(
        pane && edge && canMovePane(useTabsStore.getState(), paneId, pane.id, edge) ? { paneId: pane.id, edge } : null,
      );
    },
    onEnd: (released) => {
      const { target, stripSlot } = useTabDragStore.getState();
      const store = useTabsStore.getState();
      let landed = false;
      if (released && stripSlot !== null) {
        store.unsplitPane(paneId, gesture.current.chipSlots[stripSlot] ?? store.tabs.length);
        landed = true;
      } else if (released && target) {
        store.movePane(paneId, target.paneId, target.edge);
        landed = true;
      }
      useTabDragStore.getState().end();
      // A drop that lands hands the eye to the pane gliding into place; one that
      // does not sends the grip back to where it was lifted from.
      setGhost(landed ? "off" : "settle");
    },
  });
  const handlers = drag(0);

  useLayoutEffect(() => {
    if (ghost === "carry") placeGhost();
    if (ghost !== "settle") return;
    const el = ghostRef.current;
    if (!el || typeof el.animate !== "function") {
      setGhost("off");
      return;
    }
    const { origin } = gesture.current;
    const animation = el.animate(
      [
        { transform: el.style.transform, opacity: 1 },
        { transform: `translate3d(${origin.x}px, ${origin.y}px, 0)`, opacity: 0 },
      ],
      { duration: SETTLE_MS, easing: EASE_OUT, fill: "forwards" },
    );
    animation.onfinish = () => setGhost("off");
    return () => animation.cancel();
  }, [ghost, placeGhost]);

  return (
    <>
      {/* The row spans the pane's top border so the grip can grow with its
          title up to max-w-md or the pane's width, whichever is smaller, and
          truncate past it; it passes the pointer through so the rest of the
          seam still resizes. */}
      <div className="pointer-events-none absolute inset-x-2 top-1 z-30 flex -translate-y-1/2 justify-center">
        <div
          ref={handleRef}
          data-testid="pane-handle"
          {...{ [PANE_HANDLE_ATTR]: "" }}
          className={cn(
            "pointer-events-auto flex h-5 max-w-md min-w-0 items-center rounded-full border bg-popover/90 text-popover-foreground shadow-xs backdrop-blur-sm",
            // It sits on the pane's top border, out of the page header's way, and
            // stays out of sight until its pane is hovered — the strip is the
            // always-visible way to move a tab; this is the shortcut on the pane.
            // A lower pane's top border is a split divider's resize band, so the
            // grip stacks above the dividers (z-20) and keeps its own pointer there.
            "opacity-0 transition-opacity duration-150 ease-[var(--ease-out)] hover:opacity-100 focus-within:opacity-100",
            // `data-pane-id` is PANE_ID_ATTR (pane-attrs.ts): the grip wakes up while its pane is hovered.
            "[[data-pane-id]:hover_&]:opacity-100",
            // A finger cannot hover to find it: on a touch screen the grip stays in
            // sight, 24px tall so a thumb can pick the pane up.
            TABLET_TOUCH_REVEAL,
            "not-phone:pointer-coarse:h-6",
            (carrying || ghost !== "off") && "!opacity-0",
          )}
        >
          <Button
            variant="ghost"
            size="xs"
            aria-label={`Move or close ${title}`}
            // `shrink` overrides the button's `shrink-0` so a long title truncates inside the grip.
            className="h-full min-w-0 shrink cursor-grab touch-none gap-1 rounded-full pr-1 pl-1.5 font-medium active:cursor-grabbing active:scale-100"
            {...handlers.handleProps}
            onClick={handlers.suppressDragClick}
          >
            <GripVerticalIcon aria-hidden className="size-3 text-muted-foreground" />
            <span className="truncate">{title}</span>
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={`Close pane ${title}`}
            className="mr-0.5 rounded-full text-muted-foreground"
            onClick={() => void closeChatPane(paneId)}
          >
            <XIcon aria-hidden className="size-3" />
          </Button>
        </div>
      </div>
      {ghost !== "off" &&
        createPortal(
          <div
            ref={ghostRef}
            aria-hidden
            className="pointer-events-none fixed top-0 left-0 z-[70] will-change-transform"
          >
            <div className="flex h-7 max-w-56 animate-in items-center gap-2 rounded-full border bg-popover px-3 text-xs font-medium text-popover-foreground shadow-xl fade-in zoom-in-95 duration-150">
              <TabIcon tab={tab} chat={chat} />
              <span className="truncate">{title}</span>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
