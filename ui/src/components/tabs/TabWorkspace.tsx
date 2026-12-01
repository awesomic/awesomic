import { Activity, memo, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type Location, type NavigationType, type RouteObject, useLocation, useNavigationType } from "react-router-dom";
import { RouteErrorBoundary } from "@/components/shell/RouteErrorBoundary";
import { cn } from "@/components/ui/cn";
import { viewTabOwners } from "@/lib/chat-view-tabs";
import { useTabDragStore } from "@/stores/tab-drag-store";
import {
  clampRatio,
  dropPreviewRect,
  type LayoutNode,
  type PaneNode,
  paneRects,
  panesOf,
  type Rect,
  type SplitNode,
  setSplitRatio,
  shownPanes,
  splitRect,
  splitRects,
} from "@/stores/tabs-layout";
import { FIRST_PANE_ID, type TabDescriptor, useTabsStore } from "@/stores/tabs-store";
import { useRetainedTaskConversations } from "@/stores/task-conversation-store";
import { pauseWhenHidden } from "./hidden-tab-frames";
import { NavigationRenderedSignal } from "./NavigationRenderedSignal";
import { PaneHandle } from "./PaneHandle";
import { PANE_HANDLE_ATTR, PANE_ID_ATTR, TAB_WORKSPACE_ATTR } from "./pane-attrs";
import { PaneRoutes } from "./pane-router";
import { KEEP_ALIVE_HIDDEN_TAB_LIMIT, mountedTabIds, stableMountOrder } from "./tab-keep-alive";
import { tabTaskId } from "./tab-meta";
import { useSinglePane } from "./use-single-pane";
import { ViewTabBar } from "./ViewTabBar";

/** Whether a press or focus landed on a pane's own handle, which acts without focusing the pane. */
function onPaneHandle(target: EventTarget | null): boolean {
  return Boolean((target as Element | null)?.closest?.(`[${PANE_HANDLE_ATTR}]`));
}

function percentBox(rect: Rect): React.CSSProperties {
  return {
    left: `${rect.x * 100}%`,
    top: `${rect.y * 100}%`,
    width: `${rect.width * 100}%`,
    height: `${rect.height * 100}%`,
  };
}

function PaneFallback() {
  return (
    <div className="flex h-full w-full items-center justify-center">
      <div className="size-6 animate-spin rounded-full border-2 border-foreground border-t-transparent" />
    </div>
  );
}

/**
 * The page inside a pane. Memoized on what it renders, so a resize drag or a
 * focus change elsewhere restyles the frame around it without re-rendering the
 * page itself.
 */
const PaneBody = memo(function PaneBody({
  routes,
  tab,
  paneId,
  visible,
  focused,
  windowLocation,
  windowNavigationType,
}: {
  routes: RouteObject[];
  tab: TabDescriptor;
  paneId: string;
  visible: boolean;
  focused: boolean;
  windowLocation: Location | null;
  windowNavigationType: NavigationType;
}) {
  return (
    <RouteErrorBoundary boundaryKey={`${tab.id}:${tab.path}`}>
      <Suspense fallback={<PaneFallback />}>
        <PaneRoutes
          routes={routes}
          tab={tab}
          paneId={paneId}
          visible={visible}
          focused={focused}
          windowLocation={windowLocation}
          windowNavigationType={windowNavigationType}
        />
        {visible && focused && <NavigationRenderedSignal locationKey={windowLocation?.key} />}
      </Suspense>
    </RouteErrorBoundary>
  );
});

function SplitDivider({
  split,
  rect,
  containerRef,
  onDraft,
  onCommit,
}: {
  split: SplitNode;
  rect: Rect;
  containerRef: React.RefObject<HTMLDivElement | null>;
  onDraft: (ratio: number | null) => void;
  onCommit: (ratio: number) => void;
}) {
  const row = split.direction === "row";
  const seam: React.CSSProperties = row
    ? {
        left: `${(rect.x + rect.width * split.ratio) * 100}%`,
        top: `${rect.y * 100}%`,
        height: `${rect.height * 100}%`,
      }
    : {
        top: `${(rect.y + rect.height * split.ratio) * 100}%`,
        left: `${rect.x * 100}%`,
        width: `${rect.width * 100}%`,
      };
  const frame = useRef(0);
  const ratioAt = (event: React.PointerEvent) => {
    const box = containerRef.current?.getBoundingClientRect();
    if (!box) return split.ratio;
    return clampRatio(
      row
        ? (event.clientX - box.left - rect.x * box.width) / (rect.width * box.width)
        : (event.clientY - box.top - rect.y * box.height) / (rect.height * box.height),
    );
  };
  return (
    // biome-ignore lint/a11y/useSemanticElements: a pane splitter is a focusable, draggable ARIA separator widget; an <hr> cannot take focus or a pointer gesture.
    <div
      role="separator"
      tabIndex={0}
      aria-orientation={row ? "vertical" : "horizontal"}
      aria-valuenow={Math.round(split.ratio * 100)}
      aria-valuemin={15}
      aria-valuemax={85}
      aria-label="Resize panes"
      data-testid="pane-divider"
      style={seam}
      className={cn(
        "group/divider absolute z-20 flex touch-none items-center justify-center outline-none",
        row ? "w-3 -translate-x-1/2 cursor-col-resize" : "h-3 -translate-y-1/2 cursor-row-resize",
        // A finger gets a 24px band to grab: the seam is the 8px gap between panes.
        row ? "not-phone:pointer-coarse:w-6" : "not-phone:pointer-coarse:h-6",
      )}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        onDraft(split.ratio);
      }}
      onPointerMove={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const ratio = ratioAt(event);
        cancelAnimationFrame(frame.current);
        frame.current = requestAnimationFrame(() => onDraft(ratio));
      }}
      onPointerUp={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        cancelAnimationFrame(frame.current);
        onCommit(ratioAt(event));
      }}
      onPointerCancel={() => {
        cancelAnimationFrame(frame.current);
        onDraft(null);
      }}
      // A drag whose release never reaches the divider (capture taken away) must
      // not leave the resize preview over the panes.
      onLostPointerCapture={() => {
        cancelAnimationFrame(frame.current);
        onDraft(null);
      }}
      onDoubleClick={() => onCommit(0.5)}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 0.1 : 0.03;
        const back = row ? "ArrowLeft" : "ArrowUp";
        const forward = row ? "ArrowRight" : "ArrowDown";
        if (event.key === back) onCommit(clampRatio(split.ratio - step));
        else if (event.key === forward) onCommit(clampRatio(split.ratio + step));
        else return;
        event.preventDefault();
      }}
    >
      <span
        aria-hidden
        className={cn(
          "rounded-full bg-transparent transition-colors duration-150 group-hover/divider:bg-primary/40 group-focus-visible/divider:bg-primary/60 group-active/divider:bg-primary/60",
          // Nothing hovers under a finger, so a touch screen always shows the grabber, as iPadOS does.
          "not-phone:pointer-coarse:bg-muted-foreground/40",
          row ? "h-10 w-1" : "h-1 w-10",
        )}
      />
    </div>
  );
}

/** The two boxes a divider drag will give its panes, drawn over them until release. */
function ResizePreview({ layout, splitId }: { layout: LayoutNode | null; splitId: string }) {
  const entry = splitRects(layout).find(({ split }) => split.id === splitId);
  if (!entry) return null;
  const boxes = splitRect(entry.rect, entry.split.direction, entry.split.ratio);
  return (
    <>
      {/* Covers the split itself, so the pages behind do not show through the gap between the boxes. */}
      <div aria-hidden style={percentBox(entry.rect)} className="pointer-events-none absolute z-10 bg-background" />
      {boxes.map((box, index) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: always exactly the split's two sides.
          key={index}
          aria-hidden
          data-testid="pane-resize-preview"
          style={percentBox(box)}
          className="pointer-events-none absolute z-10 p-1"
        >
          {/* Opaque, so the panes' old edges under it do not read as a third box. */}
          <div className="h-full w-full rounded-xl border-2 border-primary/40 bg-muted shadow-xs" />
        </div>
      ))}
    </>
  );
}

/** Where a carried tab will land, drawn over the panes while the drag is live. */
function DropPreview({ layout }: { layout: LayoutNode | null }) {
  const dragging = useTabDragStore((state) => state.tabId !== null);
  const target = useTabDragStore((state) => state.target);
  const live = useMemo(() => {
    const paneRect = target ? paneRects(layout).get(target.paneId) : undefined;
    return paneRect && target ? dropPreviewRect(paneRect, target.edge) : null;
  }, [layout, target]);
  // Off every target the preview fades out where it last was, instead of vanishing.
  const [last, setLast] = useState<Rect | null>(null);
  useLayoutEffect(() => {
    if (live) setLast(live);
    else if (!dragging) setLast(null);
  }, [live, dragging]);
  const rect = live ?? last;
  if (!dragging || !rect) return null;
  return (
    <div
      aria-hidden
      data-testid="pane-drop-preview"
      data-drop-edge={target?.edge ?? "none"}
      style={percentBox(rect)}
      className={cn(
        "pointer-events-none absolute z-30 p-1.5 transition-[left,top,width,height,opacity] duration-200 ease-[var(--ease-out)]",
        target ? "opacity-100" : "opacity-0",
      )}
    >
      <div className="h-full w-full rounded-xl border-2 border-primary/50 bg-primary/10 shadow-lg" />
    </div>
  );
}

const POP = "POP" as NavigationType;

/** The React key of the page rendered before the first tab exists; the first tab adopts it. */
const BOOT_KEY = "boot";

/**
 * The window's content area: a live page per tab, the ones in the layout on
 * screen and the most recently used others kept alive behind them.
 *
 * Pages are keyed by tab id and rendered flat, positioned by the layout's
 * fractions, rather than nested inside split containers or keyed by pane.
 * Switching tabs therefore never re-points one page at another tab's address:
 * each tab keeps its own React tree — composer, scroll position, live session —
 * and a tab moving between panes, or into a split, only moves its box. A hidden
 * tab stays mounted inside a hidden `Activity`, so its state and DOM survive
 * while its effects pause; past the keep-alive cap the least recently used one
 * unmounts. A phone and an upright iPad show the focused pane alone
 * (`useSinglePane`); the split waits in the layout for a wider screen.
 */
export function TabWorkspace({ routes, windowOwnsFocus }: { routes: RouteObject[]; windowOwnsFocus: boolean }) {
  const singlePane = useSinglePane();
  const windowLocation = useLocation();
  const windowNavigationType = useNavigationType();
  const layout = useTabsStore((state) => state.layout);
  const tabs = useTabsStore((state) => state.tabs);
  const activeTabId = useTabsStore((state) => state.activeTabId);
  const focusedPaneId = useTabsStore((state) => state.focusedPaneId);
  const focusPane = useTabsStore((state) => state.focusPane);
  const resizeSplit = useTabsStore((state) => state.resizeSplit);
  const liftedTabId = useTabDragStore((state) => state.tabId);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [draft, setDraft] = useState<{ splitId: string; ratio: number } | null>(null);
  const shownLayout = useMemo(
    () => (draft && layout ? setSplitRatio(layout, draft.splitId, draft.ratio) : layout),
    [draft, layout],
  );
  // Before the first tab exists the window shows its own address in the pane
  // that tab will get, so the page does not remount when the tab arrives.
  const bootTab = useMemo<TabDescriptor | null>(
    () =>
      layout
        ? null
        : { id: "", kind: "preview", path: `${windowLocation.pathname}${windowLocation.search}`, title: "" },
    [layout, windowLocation.pathname, windowLocation.search],
  );
  // Panes lay out from the committed layout: a divider drag moves the divider and
  // a preview of the new boxes, and the pages inside resize once, on release.
  // Laying out and painting two whole pages on every pointer frame held a long
  // chat's resize to a few frames a second.
  const allPanes = layout ? panesOf(layout) : [{ type: "pane" as const, id: FIRST_PANE_ID, tabId: "" }];
  const panes: PaneNode[] = layout ? shownPanes(layout, focusedPaneId, singlePane) : allPanes;
  const split = panes.length > 1;
  const rects = split ? paneRects(layout) : null;

  // The tab that arrives in the boot page's pane takes over its key, so that
  // page carries on as the tab's own. Recomputed idempotently during render.
  const bootOwnerRef = useRef<string | null>(null);
  const bootShownRef = useRef(false);
  if (bootTab) {
    bootShownRef.current = true;
    bootOwnerRef.current = null;
  } else if (bootShownRef.current) {
    bootShownRef.current = false;
    bootOwnerRef.current = allPanes.find((pane) => pane.id === focusedPaneId)?.tabId ?? allPanes[0]?.tabId ?? null;
  }
  const keyOf = (tabId: string) => (bootTab || tabId === bootOwnerRef.current ? BOOT_KEY : tabId);

  // Which tabs keep a live page, and the stable order they render in.
  const tabById = useMemo(() => new Map(tabs.map((tab) => [tab.id, tab])), [tabs]);
  // A chat's views share one pane: it shows their inner tabs above the page.
  const viewOwners = useMemo(() => viewTabOwners(tabs), [tabs]);
  // An open chat tab keeps its loaded conversation and reading position even
  // after its page is unmounted, so going back to it lands where it was left.
  const tabTaskIds = useMemo(() => tabs.flatMap((tab) => tabTaskId(tab.path) ?? []), [tabs]);
  useRetainedTaskConversations(tabTaskIds);
  const recencyRef = useRef<readonly string[]>([]);
  const orderRef = useRef<readonly string[]>([]);
  if (!bootTab) {
    recencyRef.current = mountedTabIds(
      recencyRef.current,
      panes.map((pane) => pane.tabId),
      activeTabId,
      new Set(tabById.keys()),
      KEEP_ALIVE_HIDDEN_TAB_LIMIT,
    );
    orderRef.current = stableMountOrder(orderRef.current, recencyRef.current);
  }
  const paneByTabId = new Map(panes.map((pane) => [pane.tabId, pane]));
  const mounted: { tab: TabDescriptor; pane: PaneNode | null }[] = bootTab
    ? [{ tab: bootTab, pane: panes[0] ?? null }]
    : orderRef.current.flatMap((tabId) => {
        const tab = tabById.get(tabId);
        return tab ? [{ tab, pane: paneByTabId.get(tabId) ?? null }] : [];
      });

  // A pane that was not on screen last render slides in; the first render and a
  // phone's single pane appear without ceremony.
  const knownPanes = useRef<Set<string> | null>(null);
  const entering = new Set<string>();
  if (knownPanes.current) for (const pane of panes) if (!knownPanes.current.has(pane.id)) entering.add(pane.id);
  useEffect(() => {
    knownPanes.current = new Set(panes.map((pane) => pane.id));
  });

  return (
    <div
      ref={containerRef}
      {...{ [TAB_WORKSPACE_ATTR]: "" }}
      data-split={split ? "" : undefined}
      className={cn("relative min-h-0 w-full flex-1 overflow-hidden", split && "bg-muted/40")}
    >
      {mounted.map(({ tab, pane }) => {
        const focused = pane !== null && (bootTab !== null || pane.id === focusedPaneId);
        const rect = pane ? rects?.get(pane.id) : undefined;
        return (
          <Activity key={keyOf(tab.id)} mode={pane ? "visible" : "hidden"}>
            <section
              ref={pauseWhenHidden}
              {...(pane ? { [PANE_ID_ATTR]: pane.id } : {})}
              aria-label={split ? tab.title : undefined}
              data-focused={focused ? "" : undefined}
              style={rect ? percentBox(rect) : undefined}
              className={cn(
                "absolute min-h-0 min-w-0",
                rect ? "p-1" : "inset-0",
                // Boxes snap to their new place: animating left/top/width/height
                // would lay out the whole page inside again on every frame.
                pane && entering.has(pane.id) && "animate-in fade-in zoom-in-95 duration-300 ease-[var(--ease-out)]",
              )}
              onPointerDownCapture={(event) => {
                if (pane && !focused && !onPaneHandle(event.target)) focusPane(pane.id);
              }}
              onFocusCapture={(event) => {
                if (pane && !focused && !onPaneHandle(event.target)) focusPane(pane.id);
              }}
            >
              <div
                className={cn(
                  "relative flex h-full w-full flex-col overflow-hidden bg-background transition-[opacity,scale] duration-200 ease-[var(--ease-out)] [contain:strict]",
                  // The pane a carried tab is leaving recedes while it travels.
                  split && liftedTabId === tab.id && "scale-[0.985] opacity-45",
                  split && "rounded-xl border shadow-xs transition-[border-color,box-shadow] duration-200",
                  split && (focused ? "border-primary/35 shadow-sm" : "border-border"),
                  // Panes stay inert under a live resize, so an embedded frame cannot swallow the pointer.
                  draft && "pointer-events-none select-none",
                )}
              >
                {pane && !singlePane && viewOwners.has(tab.id) && (
                  <ViewTabBar ownerId={viewOwners.get(tab.id) ?? ""} paneId={pane.id} activeTabId={tab.id} />
                )}
                <div className="flex min-h-0 flex-1 flex-col">
                  <PaneBody
                    routes={routes}
                    tab={tab}
                    paneId={pane?.id ?? ""}
                    visible={pane !== null}
                    focused={focused}
                    windowLocation={focused && windowOwnsFocus ? windowLocation : null}
                    // Only the pane reading the window's location needs how it got
                    // there; the others keep a constant so a window navigation does
                    // not re-render their pages.
                    windowNavigationType={focused && windowOwnsFocus ? windowNavigationType : POP}
                  />
                </div>
              </div>
              {split && pane && <PaneHandle paneId={pane.id} tab={tab} />}
            </section>
          </Activity>
        );
      })}
      {split &&
        splitRects(shownLayout).map(({ split: node, rect }) => (
          <SplitDivider
            key={node.id}
            split={node}
            rect={rect}
            containerRef={containerRef}
            onDraft={(ratio) => setDraft(ratio === null ? null : { splitId: node.id, ratio })}
            onCommit={(ratio) => {
              resizeSplit(node.id, ratio);
              setDraft(null);
            }}
          />
        ))}
      {/* Only once the divider has actually moved: a click or a double-click reset never blanks the panes. */}
      {split && draft && shownLayout !== layout && <ResizePreview layout={shownLayout} splitId={draft.splitId} />}
      {!singlePane && <DropPreview layout={layout} />}
    </div>
  );
}
